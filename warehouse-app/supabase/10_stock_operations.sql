-- Read models over existing inventory, current instructions and immutable stock postings.
-- Applying this migration does not post, cancel, or update existing warehouse transactions.
begin;
set local search_path=warehouse_master,pg_catalog;

create function warehouse_master.order_customer_key(v text) returns text
language sql immutable returns null on null input set search_path='' as $$
 select nullif(lower(btrim(regexp_replace(btrim(v),'^(㈜|\(주\))\s*|\s*(㈜|\(주\))$','','g'))),'')
$$;
create function warehouse_master.dispatch_fields(doc jsonb, line jsonb) returns jsonb
language sql immutable set search_path='' as $$
 select jsonb_strip_nulls(jsonb_build_object(
  'order_ref',coalesce(nullif(btrim(line->>'order_ref'),''),nullif(btrim(doc->>'order_ref'),'')),
  'order_customer',coalesce(nullif(btrim(line->>'order_customer'),''),nullif(btrim(doc->>'order_customer'),'')),
  'ship_to',coalesce(nullif(btrim(line->>'ship_to'),''),nullif(btrim(doc->>'ship_to'),''))))
$$;
create function warehouse_master.stock_unit(label text,kind text) returns text language sql immutable set search_path='' as $$
 select case when kind='part' then '개' when kind in ('motor','finished') then '대'
 when label ~ '손잡이|소음기|날개|휠터|필터|명판|벨트|플랜지|후렌지' then '개' else '대' end
$$;
create function warehouse_master.dispatch_method(category text,method text,raw text,remarks text,doctype text) returns text
language sql immutable set search_path='' as $$
 select case when category='production_out' then '생산출고' when category<>'sale' then category
 when method='화물' and (concat_ws(' ',raw,remarks) ~ '대신\s*(화물|택배)' or
   (doctype ~ '대신\s*(화물|택배)' and coalesce(raw,'화물') in ('화물','') and
   coalesce(remarks,'') !~ '(경동|합동|천일|다른)\s*(화물|택배)')) then '대신화물'
 else coalesce(nullif(method,''),'방식 미확인') end
$$;

-- Reservation eligibility is independent of picking completion and the shipping date.
create view reserved_dispatch as
 select w.id,w.item_id,w.stock_qty
 from work_rows w where w.doc_status='current' and w.batch_id is null and w.decision in ('ready','pending')
 and w.origin<>'correction' and w.item_id is not null and w.stock_managed and w.stock_qty>0 and w.direction=-1
 and w.category in ('sale','production_out') and not exists(select from work_documents h
  where h.suspected_case=w.case_id and h.status='unlinked' and h.deferred);

create function public.wm8_inventory(p_query text default '',p_all boolean default false) returns jsonb
language plpgsql stable security definer set search_path=warehouse_master,pg_catalog,pg_temp as $$
declare q text:=norm(coalesce(p_query,''));
begin
 perform member_role();
 return (with reserved as (select item_id,sum(stock_qty) waiting from reserved_dispatch group by item_id),
 data as (select c.*,coalesce(r.waiting,0) waiting,
  case when c.qty is not null then greatest(c.qty-coalesce(r.waiting,0),0) end available,
  case when c.qty is not null then greatest(coalesce(r.waiting,0)-c.qty,0) end shortage,
  stock_unit(c.name,s.order_kind) unit
  from catalog_items c join items i on i.id=c.id left join sku_details s on s.item_id=i.id left join reserved r on r.item_id=i.id
  where (p_all or q<>'' or not c.made_to_order or c.qty is distinct from 0 or r.waiting>0)
  and (matches(i,q) or strpos(norm(concat_ws(' ',c.display_name,c.sku,c.spec,array_to_string(s.aliases,' '))),q)>0))
 select jsonb_build_object('at',statement_timestamp(),'rows',coalesce(jsonb_agg(to_jsonb(data) order by ordinal),'[]')) from data);
end $$;

-- Explicit supplemental links for an administrator's confirmation. Stock and immutable source rows are untouched.
create table order_line_links (
 case_id uuid not null references work_cases, line_key text not null,item_id uuid not null references items,
 customer text not null check(length(btrim(customer)) between 1 and 250),
 order_ref text not null check(length(btrim(order_ref)) between 1 and 250),
 revision integer not null default 1, primary key(case_id,line_key,item_id)
);
alter table order_line_links enable row level security;
revoke all on order_line_links from public,anon,authenticated,service_role;

-- Some older dispatch instructions explicitly identify the date of the production receipt in Korean.
-- A date is evidence only together with the exact customer, SKU and one identifiable order.
create function warehouse_master.receipt_reference_date(note text,dispatch_day date) returns date
language plpgsql immutable set search_path=pg_catalog,pg_temp as $$
declare m text[]; yr int; mo int; dy int; candidate date; answer date;
begin
 for m in select regexp_matches(note,
  '(?<![0-9])(?:([0-9]{4})\s*[-./년]\s*)?(?:([0-9]{1,2})\s*[-./월]\s*)?([0-9]{1,2})\s*일?\s*(?:자\s*)?(?:생산\s*)?입고(?!\s*(?:예정|계획|요청))','g') loop
  yr:=coalesce(m[1]::int,extract(year from dispatch_day)::int);
  mo:=coalesce(m[2]::int,extract(month from dispatch_day)::int); dy:=m[3]::int;
  if m[1] is null and m[2] is not null and mo>extract(month from dispatch_day) then yr:=yr-1;end if;
  if m[2] is null and dy>extract(day from dispatch_day) then
   yr:=extract(year from dispatch_day-interval '1 month');mo:=extract(month from dispatch_day-interval '1 month');
  end if;
  candidate:=make_date(yr,mo,dy);
  if candidate>dispatch_day or (answer is not null and answer<>candidate) then return null;end if;
  answer:=candidate;
 end loop;
 return answer;
exception when datetime_field_overflow then return null;
end $$;

create view dispatch_source as
 select l.id,l.document_id,d.document_type,d.external_id,
 coalesce(f.meta->>'ship_to',nullif(btrim((regexp_match(coalesce(lin.analysis->>'remarks',''),
 '(?:^|[;·|\n])\s*(?:받는\s*곳|배송지|수령처|착지)(?:\s*[:：]\s*|\s+)((?:[^.;·|\n,。]|\.(?=[^\s.;·|,。]))+)(?:\.(?:\s|$)|[;·|\n,。]|$)'))[1]),'')) ship_to,
 f.meta->>'order_ref' order_ref, f.meta->>'order_customer' order_customer,
 nullif(d.payload#>>'{source,message_id}','') message_id,nullif(d.payload#>>'{source,reply_to}','') reply_to
 from work_lines l join work_documents d on d.id=l.document_id left join line_plans lin on lin.line_id=l.id
 cross join lateral(select dispatch_fields(d.payload,d.payload->'lines'->(l.pos-1)) meta) f;

create function warehouse_master.dispatch_rows(rows_in jsonb) returns jsonb
language sql stable set search_path=warehouse_master,pg_catalog,pg_temp as $$
 select coalesce(jsonb_agg(row||jsonb_build_object('ship_to',s.ship_to,'ship_group',
 dispatch_method(row->>'category',case when coalesce((row->>'record_rev')::int,0)>0 then shipping_method(row->>'record_method_raw') else row->>'method' end,
 coalesce(row->>'record_method_raw',row->>'method_raw'),row->>'remarks',s.document_type)) order by n),'[]')
 from jsonb_array_elements(rows_in) with ordinality x(row,n) left join dispatch_source s on s.id=(row->>'id')::uuid
$$;

create function public.wm8_picking(p_day date) returns jsonb language plpgsql stable security definer set search_path=warehouse_master,pg_catalog,pg_temp as $$
declare v jsonb;
begin
 perform member_role(); v:=public.wm6_picking(p_day);
 return v||jsonb_build_object('rows',warehouse_master.dispatch_rows(v->'rows'));
end $$;
create function public.wm8_day(p_day date) returns jsonb language plpgsql stable security definer set search_path=warehouse_master,pg_catalog,pg_temp as $$
declare v jsonb;
begin
 perform member_role(); v:=day_view(p_day);
 return v||jsonb_build_object('rows',dispatch_rows(v->'rows'));
end $$;


create function public.wm8_sales(p_filters jsonb default '{}') returns jsonb language plpgsql stable security definer
set search_path=warehouse_master,pg_catalog,pg_temp as $$
begin
 perform member_role();
 return (with sold as (
  select m.*,src.ship_to,dispatch_method('sale',m.record_method,m.record_method_raw,
    case when m.record_method=m.method then lp.analysis->>'remarks' end,
    case when m.record_method=m.method then src.document_type end) ship_group,
    stock_unit(m.name,coalesce(sd.order_kind,lp.analysis->>'product_kind')) unit
  from reported_movements m join posted_lines pl on pl.entry_id=m.id join close_batches b on b.id=pl.batch_id
  join dispatch_source src on src.id=pl.line_id left join line_plans lp on lp.line_id=pl.line_id left join sku_details sd on sd.item_id=m.item_id
  where m.category='sale' and not m.record_deleted
    and (nullif(p_filters->>'from','') is null or m.work_day>=(p_filters->>'from')::date)
    and (nullif(p_filters->>'to','') is null or m.work_day<=(p_filters->>'to')::date)
    and (nullif(p_filters->>'method','') is null or m.record_method=p_filters->>'method')
    and strpos(lower(concat_ws(' ',m.record_customer,src.ship_to)),lower(coalesce(p_filters->>'customer','')))>0
    and strpos(norm(concat_ws(' ',m.name,m.sku,m.spec,m.display_name)),norm(coalesce(p_filters->>'query','')))>0)
 select jsonb_build_object('more',false,'rows',coalesce(jsonb_agg(to_jsonb(sold) order by work_day desc,id),'[]')) from sold);
end $$;

create view order_activity as
 select w.id,w.case_id,w.case_key,w.document_id,w.external_id,w.related_document,w.line_key,w.item_id,
 w.standard_spec,c.display_name,w.work_day,w.category,w.direction,w.rev,w.decision,w.doc_status,w.entry_id,
 w.batch_id,case when (w.category='production_in' and e.kind='out') or (w.category<>'production_in' and e.kind='in')
  then -e.amount else coalesce(e.amount,p.stock_qty,0) end amount,stock_unit(w.name,coalesce(sd.order_kind,w.product_kind)) unit,
 coalesce(s.order_customer,link.customer,nullif(btrim(w.customer),'')) customer,
 coalesce(s.order_ref,link.order_ref,case when w.category='production_in' then w.case_key end) order_ref,
 s.message_id,s.reply_to,receipt_reference_date(concat_ws(' ',w.remarks,w.match_basis),w.work_day) referred_day,
 fingerprint(jsonb_build_array(w.id,w.item_id,w.rev,w.batch_id,link.revision)) stamp
 from work_rows w join catalog_items c on c.id=w.item_id left join sku_details sd on sd.item_id=w.item_id
 join dispatch_source s on s.id=w.id left join entries e on e.id=w.entry_id
 left join reserved_dispatch p on p.id=w.id
 left join order_line_links link on link.case_id=w.case_id and link.line_key=w.line_key and link.item_id=w.item_id
  and (w.category<>'sale' or order_customer_key(link.customer)=order_customer_key(w.customer))
 where w.variant='order' and w.item_id is not null and w.stock_managed and w.category in ('sale','production_in','production_out')
 and (w.entry_id is not null or p.id is not null);

create function public.wm8_orders(p_completed boolean default false) returns jsonb language plpgsql stable security definer
set search_path=warehouse_master,pg_catalog,pg_temp as $$
begin
 perform member_role();
 return (with activity as materialized(select a.*,order_customer_key(customer) customer_key from order_activity a),
 receipts as materialized(select * from activity where category='production_in' and entry_id is not null),
 outgoing as (select a.*,choice.matched_ref from activity a left join lateral(
   select case when count(distinct r.order_ref)=1 then min(r.order_ref) end matched_ref
   from receipts r where r.item_id=a.item_id and r.customer_key=a.customer_key and
   (case when a.order_ref is not null then r.order_ref=a.order_ref else
    r.case_id=a.case_id or r.document_id=a.related_document or a.reply_to in (r.external_id,r.message_id,r.case_key)
    or (a.referred_day is not null and a.referred_day=r.work_day) end)) choice on true where a.category<>'production_in'),
 totals as (select customer_key,order_ref,item_id,min(customer) customer,min(display_name) name,min(standard_spec) spec,min(unit) unit,
  min(work_day) first_day,sum(amount) received from receipts where customer_key is not null group by customer_key,order_ref,item_id),
 shipped as (select customer_key,matched_ref,item_id,
  coalesce(sum(amount) filter(where entry_id is null),0) waiting,coalesce(sum(amount) filter(where entry_id is not null),0) shipped
  from outgoing where matched_ref is not null group by customer_key,matched_ref,item_id),
 balance as (select t.*,coalesce(s.waiting,0) waiting,coalesce(s.shipped,0) shipped,t.received-coalesce(s.shipped,0) remaining
  from totals t left join shipped s on (s.customer_key,s.matched_ref,s.item_id)=(t.customer_key,t.order_ref,t.item_id)),
 unassigned as (select id,item_id,display_name,work_day,category,amount,unit,customer,order_ref,stamp,case_key,entry_id from receipts where customer_key is null
  union all select id,item_id,display_name,work_day,category,amount,unit,customer,order_ref,stamp,case_key,entry_id from outgoing where matched_ref is null)
 select jsonb_build_object('rows',(select coalesce(jsonb_agg(to_jsonb(b) order by customer_key,first_day,order_ref,name),'[]') from balance b where p_completed or remaining<>0),
 'unassigned',(select coalesce(jsonb_agg(to_jsonb(u) order by work_day,display_name,id),'[]') from unassigned u),
 'choices',(select coalesce(jsonb_agg(jsonb_build_object('item_id',item_id,'customer',customer,'order_ref',order_ref,'first_day',first_day)
 order by first_day desc,customer),'[]') from totals)));
end $$;

create function public.wm8_bind_order(p_line uuid,p_stamp text,p_customer text,p_order_ref text) returns void language plpgsql security definer
set search_path=warehouse_master,pg_catalog,pg_temp as $$
declare actor text:=require_admin(); w order_activity%rowtype; previous order_line_links%rowtype; customer_name text:=btrim(p_customer); ref text:=btrim(p_order_ref);
begin
 perform work_lock();
 select * into w from order_activity where id=p_line;
 if not found or w.case_id is null then raise exception 'WM_NOT_FOUND';end if;
 if customer_name is null or ref is null or length(customer_name) not between 1 and 250 or length(ref) not between 1 and 250 then raise exception 'WM_INVALID';end if;
 select * into previous from order_line_links where (case_id,line_key,item_id)=(w.case_id,w.line_key,w.item_id);
 if previous.customer=customer_name and previous.order_ref=ref then return;end if;
 if w.stamp is distinct from p_stamp then raise exception 'WM_STALE';end if;
 if exists(select from dispatch_source s where s.id=w.id and (s.order_ref is not null and s.order_ref<>ref or s.order_customer is not null and order_customer_key(s.order_customer)<>order_customer_key(customer_name))) then raise exception 'WM8_ORDER';end if;
 if w.customer is not null and order_customer_key(w.customer)<>order_customer_key(customer_name) then raise exception 'WM8_ORDER';end if;
 if w.category<>'production_in' and not exists(select from order_activity r where r.category='production_in' and r.entry_id is not null and r.item_id=w.item_id
   and order_customer_key(r.customer)=order_customer_key(customer_name) and r.order_ref=ref) then raise exception 'WM8_ORDER';end if;
 insert into order_line_links(case_id,line_key,item_id,customer,order_ref) values(w.case_id,w.line_key,w.item_id,customer_name,ref)
 on conflict(case_id,line_key,item_id) do update set customer=excluded.customer,order_ref=excluded.order_ref,revision=order_line_links.revision+1;
 perform event(w.document_id,w.id,'order_assignment',actor,to_jsonb(previous),jsonb_build_object('customer',customer_name,'order_ref',ref));
end $$;

create or replace function warehouse_master.registration_receipt(doc uuid, expected jsonb) returns jsonb
language sql stable set search_path=warehouse_master,pg_catalog,pg_temp as $$
 with actual as materialized (
  select w.line_key as line_id,w.pos,w.raw_name,w.spec as raw_spec,w.read_qty as raw_qty,w.final_qty,
   w.item_id,w.standard_name,w.standard_spec,w.product_kind,w.variant,w.category,w.customer,w.method,w.method_raw,
   w.pick_required,w.pick_qty,w.stock_managed,w.stock_qty,w.decision,
   src.order_ref,src.order_customer,fields.meta->>'ship_to' ship_to,
   b.id as batch_id,b.approved_at,e.id as entry_id,e.before_qty,e.after_qty
  from work_rows w join dispatch_source src on src.id=w.id join work_documents d on d.id=w.document_id
  cross join lateral (select dispatch_fields(d.payload,d.payload->'lines'->(w.pos-1)) meta) fields left join close_batches b on b.id=w.batch_id
  left join entries e on e.id=w.entry_id and e.item_id=w.item_id and b.id is not null
  where w.document_id=doc
 ), checked as (
  select coalesce(p->>'line_id',a.line_id) line_id,
   case when a.line_id is null then array['missing'] when p is null then array['unexpected']
   else array(select k from unnest(array['raw_name','raw_spec','raw_qty','final_qty','item_id','standard_name','standard_spec',
    'product_kind','variant','category','customer','method','method_raw','pick_required','pick_qty','stock_managed','stock_qty','order_ref','order_customer','ship_to']) k
    where nullif(to_jsonb(a)->>k,'') is distinct from nullif(p->>(case when k='final_qty' then 'raw_qty' else k end),'')) end fields
  from jsonb_array_elements(expected) p full join actual a on a.line_id=p->>'line_id'
 )
 select jsonb_build_object('document_id',d.external_id,'case_id',c.external_key,'work_date',d.work_day,'status',d.status,
  'lines',(select coalesce(jsonb_agg(to_jsonb(a)-'pos' order by pos),'[]') from actual a),
  'differences',(select coalesce(jsonb_agg(to_jsonb(m) order by line_id),'[]') from checked m where cardinality(fields)>0))
 from work_documents d left join work_cases c on c.id=d.case_id where d.id=doc
$$;

create or replace function warehouse_master.preflight(j jsonb,origin_name text) returns jsonb
language plpgsql stable set search_path=warehouse_master,pg_catalog,pg_temp as $$
declare ident jsonb; plans jsonb; reasons text[]:='{}'; duplicate_doc uuid; stored jsonb; line jsonb; p jsonb; collected jsonb:='[]'; stamp text; problem text; effective jsonb; opening integer; current_qty integer; valid_seed boolean;
begin
 j:=j-'preview_stamp';
 if j->>'record_type'='opening_confirmation' and origin_name='chatgpt' then return opening_plan(j);end if;
 ident:=document_identity(j,origin_name);
 if j->>'schema_version'='2' then
  if (j-array['schema_version','document_id','case_id','version','is_revision','replaces','document_type','work_date','source_time','category','customer','method','source','lines','change_type','requester','supersedes_cancelled','preview_stamp','order_ref','order_customer','ship_to'])<>'{}'::jsonb or (j ? 'source' and (jsonb_typeof(j->'source')<>'object' or ((j->'source')-array['kind','text','name','sha256','reply_to','message_id','issuer','note'])<>'{}'::jsonb)) then
   reasons:=array_append(reasons,'지원하지 않는 문서 또는 근거 필드입니다. 입력 명세를 확인하세요.');end if;
  if exists(select from jsonb_array_elements(j->'lines') l where (l-array['line_id','raw_name','sku','spec','qty','confidence','review_reason','item_id','standard_name','standard_spec','match_basis','context','product_kind','variant','stock_managed','pick_required','category','customer','method','remarks','packing','requester','pick_qty','stock_qty','order_confirmed','opening_before','first_warehouse_receipt','order_ref','order_customer','ship_to'])<>'{}'::jsonb or
    (l ? 'pick_required' and jsonb_typeof(l->'pick_required')<>'boolean') or (l ? 'stock_managed' and jsonb_typeof(l->'stock_managed')<>'boolean')) then
   reasons:=array_append(reasons,'지원하지 않는 행 필드 또는 처리 여부 값입니다.');end if;
 end if;
 if coalesce(j->>'change_type','new') not in ('new','additional','revision','cancel') then reasons:=array_append(reasons,'지원하지 않는 변경 유형입니다.');end if;
 if j->>'change_type'='cancel' then reasons:=array_append(reasons,'취소는 관리자가 기존 미승인 문서에서 사유를 확인하고 처리하세요.');end if;
 if j->>'schema_version'='2' and (ident->>'status'='unlinked' or (j->>'change_type'='revision' and nullif(j->>'replaces','') is null)) then
  reasons:=array_append(reasons,'출고 건 및 이전 문서와의 관계를 확인하세요.');end if;
 if exists(select from jsonb_array_elements(j->'lines') x group by x->>'line_id' having count(*)>1) then raise exception 'WM2_LINE';end if;
 for line in select value from jsonb_array_elements(j->'lines') loop
  if exists(select from (values(j),(line)) a(obj) cross join unnest(array['order_ref','order_customer','ship_to']) k
    where obj ? k and (jsonb_typeof(obj->k) not in ('null','string') or length(obj->>k)>250)) then
   reasons:=array_append(reasons,intake_label(j,line)||' · 주문번호·주문 거래처·받는 곳은 각각 250자 이내의 글자로 입력하세요.');end if;
  effective:=line;
  if line->'opening_before'='null' and line->>'order_confirmed' is distinct from 'true' then effective:=line-'opening_before';end if;
  begin
   if line ? 'first_warehouse_receipt' then
    if jsonb_typeof(line->'first_warehouse_receipt')<>'boolean' then raise exception 'WM6_FIRST';end if;
    if (line->>'first_warehouse_receipt')::boolean then
     if coalesce(line->>'category',j->>'category')<>'production_in' or line->>'variant' is distinct from 'order'
      or line->>'order_confirmed' is distinct from 'true' or coalesce(line->>'opening_before','0')<>'0' then raise exception 'WM6_FIRST';end if;
     -- Older receipts materialized a zero for this explicit flag. Reproduce only their original saved plan.
     if (ident->>'duplicate')::boolean and line->>'opening_before' is null and exists (
      select from work_lines l join line_plans a on a.line_id=l.id where l.document_id=(ident->>'id')::uuid
       and l.line_key=line->>'line_id' and a.analysis->>'opening_before'='0') then
      effective:=effective||jsonb_build_object('opening_before',0);
     end if;
    end if;
   end if;
   p:=plan_line(j,effective,origin_name);
  exception when data_exception or raise_exception then
   problem:=case sqlerrm when 'WM5_CONFIRM' then '주문품 종류·모델·전체 사양과 채팅 확인 근거가 필요합니다.'
    when 'WM6_FIRST' then '창고 첫 입고는 처음 들어오는 확정 주문품의 생산입고에만 지정할 수 있습니다.'
    when 'WM2_MANUAL_ONLY' then '반품과 AS는 수기로 등록하세요.' else '원문·수량·사양 또는 행 식별자의 입력 형식을 확인하세요.' end;
   p:=jsonb_build_object('line_id',line->>'line_id','raw_name',line->>'raw_name','standard_name',line->>'standard_name','resolution','conflict','reason',problem);
  end;
  if p->>'order_action'='create' and ident->>'status'<>'current' then
   p:=(p-'order_action'-'opening_before')||jsonb_build_object('item_id',null,'resolution','order_candidate','reason','문서 관계를 먼저 확인하세요.');
  end if;
  if p->>'resolution'='conflict' or (j->>'schema_version'='2' and p->>'resolution'='unlinked' and (nullif(line->>'standard_name','') is not null or nullif(line->>'item_id','') is not null)) then reasons:=array_append(reasons,intake_label(j,line)||' · '||(p->>'reason'));end if;
  if origin_name='chatgpt' and ((not (ident->>'duplicate')::boolean and ident->>'status'='current') or
   ((ident->>'duplicate')::boolean and exists(select from work_lines l join line_plans a on a.line_id=l.id
    where l.document_id=(ident->>'id')::uuid and l.line_key=line->>'line_id' and a.analysis->>'chat_checked'='true'))) then
   p:=p||jsonb_build_object('chat_checked',true);
  end if;
  p:=p||dispatch_fields(j,line);
  if p->>'category'='sale' and p ? 'order_customer' and order_customer_key(p->>'order_customer') is distinct from order_customer_key(p->>'customer') then
   reasons:=array_append(reasons,intake_label(j,line)||' · 주문 거래처와 영업출고 거래처가 다릅니다. 받는 곳은 ship_to에 입력하세요.');end if;
  collected:=collected||jsonb_build_array(p);
 end loop;
 plans:=collected;
 if (ident->>'duplicate')::boolean then
  duplicate_doc:=(ident->>'id')::uuid;stored:=saved_plan(duplicate_doc);
  -- Replay the original creation/link disposition when the actual SKU and confirmed plan still agree.
  select coalesce(jsonb_agg(case when l ? 'order_action' and l->>'item_id'=a->>'item_id' and a ? 'order_action' then
   l||jsonb_build_object('order_action',a->>'order_action') else l end order by n),'[]') into plans
  from jsonb_array_elements(plans) with ordinality curr(l,n)
  left join jsonb_array_elements(stored) a on a->>'line_id'=l->>'line_id';
  if (ident->>'same_input')::boolean then
   select jsonb_agg(case when l-'variant_key'=a-'variant_key' and a ? 'variant_key'
    then l||jsonb_build_object('variant_key',a->'variant_key') else l end order by n) into plans
   from jsonb_array_elements(plans) with ordinality curr(l,n)
   left join jsonb_array_elements(stored) a on a->>'line_id'=l->>'line_id';
  end if;
  if (ident->>'same_input')::boolean or
     (j->>'case_id'=(select suggested_key from work_documents where id=duplicate_doc) and plans=stored) then
   ident:=ident||jsonb_build_object('registration',registration_receipt(duplicate_doc,plans));
  end if;
  ident:=ident||jsonb_build_object('already_closed',exists(select from work_rows where document_id=duplicate_doc and batch_id is not null));
  if j->>'schema_version'='2' and exists(select from work_documents d where d.id=duplicate_doc and d.suggested_key is distinct from nullif(j->>'case_id','') and d.status<>'dismissed') then
   reasons:=array_append(reasons,'동일한 원본이 다른 건으로 등록돼 있습니다. 출고 건을 확인하세요.');end if;
  if j->>'schema_version'='2' and (ident->>'same_input')::boolean is not true and
   (select jsonb_agg(x-'racks' order by ord) from jsonb_array_elements(plans) with ordinality t(x,ord)) is distinct from
   (select jsonb_agg(x-'racks' order by ord) from jsonb_array_elements(stored) with ordinality t(x,ord)) then
   reasons:=array_append(reasons,'중복 원본의 저장 결과가 다릅니다. 기존 문서와 수정본 관계를 확인하세요.');end if;
 end if;
 -- Confirm unresolved business facts in chat, before any new movement document is written.
 if origin_name='chatgpt' and not (ident->>'duplicate')::boolean then
  if ident->>'status'='unlinked' then reasons:=array_append(reasons,'출고 건과 원본 관계를 채팅에서 확인하세요.');end if;
  for p,line in select a.v,b.v from jsonb_array_elements(plans) with ordinality a(v,n)
   join jsonb_array_elements(j->'lines') with ordinality b(v,n) using(n) loop
   problem:='';current_qty:=null;opening:=null;
   if p->>'resolution'='conflict' then continue;end if;
   if ident->>'status'='reconcile' and p->>'resolution'='order_candidate' and line->>'order_confirmed'='true' then continue;end if;
   if p->>'resolution' not in ('matched','pick_only','reference') then problem:='표준 품목과 구별 사양을 채팅에서 확정하세요.';
   elsif p->>'raw_qty' is null or (p->>'pick_required')::boolean and coalesce((p->>'pick_qty')::int,0)<=0
     or (p->>'stock_managed')::boolean and coalesce((p->>'stock_qty')::int,0)<=0 then problem:='제품 수량을 채팅에서 확인하세요.';
   elsif p->>'category'='sale' and (nullif(p->>'customer','') is null or nullif(p->>'method','') is null) then problem:='영업출고 거래처와 출고 방식을 확인하세요.';
   elsif nullif(btrim(p->>'reason'),'') is not null then problem:=p->>'reason';
   elsif p->>'resolution'='matched' and (p->>'stock_managed')::boolean and ident->>'status'='current' then
    select i.qty into current_qty from items i where i.id=(p->>'item_id')::uuid;
    if line->>'first_warehouse_receipt'='true' and (current_qty is not null or exists(select from entries e where e.item_id=(p->>'item_id')::uuid)
     or exists(select from work_rows w where w.item_id=(p->>'item_id')::uuid and w.work_day<(j->>'work_date')::date
      and w.doc_status='current' and w.stock_managed and w.decision<>'exclude')) then
     problem:='이 사양에 이전 창고 거래 또는 재고가 있습니다. 첫 입고 여부를 대조하세요.';
    elsif current_qty is null and p->>'opening_before' is not null then
      select min(amount),min(amount)=max(amount) into opening,valid_seed from (
       select (x->>'opening_before')::int amount from jsonb_array_elements(plans) x where x->>'item_id'=p->>'item_id'
       union all
       select coalesce(f.quantity,(a.analysis->>'opening_before')::int) from work_rows w left join line_plans a on a.line_id=w.id
       left join draft_openings f on f.line_id=w.id and f.item_id=w.item_id and f.work_day=w.work_day
       where w.item_id=(p->>'item_id')::uuid and w.work_day=(j->>'work_date')::date and w.doc_status='current' and w.batch_id is null
       and w.stock_managed and w.decision in ('ready','pending') and w.case_id is distinct from (ident->>'case')::uuid
       and not exists(select from work_documents h where h.suspected_case=w.case_id and h.status='unlinked' and h.deferred)
       union all
       select b.quantity from order_day_balances b where b.item_id=(p->>'item_id')::uuid and b.work_day=(j->>'work_date')::date
       and b.review_id is not null and not exists(select from order_opening_reviews rr join work_lines ll on ll.id=rr.line_id
        join work_documents dd on dd.id=ll.document_id where rr.id=b.review_id and dd.case_id=(ident->>'case')::uuid)
      ) amounts;
      if not valid_seed then problem:='같은 품목의 확인된 보유량이 서로 다릅니다.';end if;
    end if;
   end if;
   if problem<>'' then reasons:=array_append(reasons,intake_label(j,line)||' · '||problem);end if;
  end loop;
 end if;
 -- Concurrent documents may change a proposed creation into reuse of the very same SKU.
 stamp:=fingerprint(jsonb_build_array(j,ident,(select jsonb_agg(x-'order_action' order by n)
 from jsonb_array_elements(plans) with ordinality t(x,n))));
 return ident||jsonb_build_object('stamp',stamp,'can_submit',cardinality(reasons)=0,'blockers',to_jsonb(reasons),'lines',plans,'stored_lines',stored);
end $$;


revoke all on reserved_dispatch,dispatch_source,order_activity from public,anon,authenticated,service_role;
revoke all on function warehouse_master.order_customer_key(text),warehouse_master.dispatch_fields(jsonb,jsonb),
 warehouse_master.stock_unit(text,text),warehouse_master.dispatch_method(text,text,text,text,text),
 warehouse_master.receipt_reference_date(text,date),warehouse_master.dispatch_rows(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.wm8_inventory(text,boolean),public.wm8_orders(boolean),public.wm8_bind_order(uuid,text,text,text),
 public.wm8_sales(jsonb),public.wm8_picking(date),public.wm8_day(date) from public,anon,authenticated,service_role;
grant execute on function public.wm8_inventory(text,boolean),public.wm8_orders(boolean),public.wm8_bind_order(uuid,text,text,text),
 public.wm8_sales(jsonb),public.wm8_picking(date),public.wm8_day(date) to authenticated;
notify pgrst,'reload schema';
commit;
