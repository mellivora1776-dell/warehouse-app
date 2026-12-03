"""Stock promises, traceable customer orders and confirmed sales on an isolated PostgreSQL."""

import unittest
import uuid

import test_workflow as old
import test_confirmed_orders as orders
import test_dispatch_calendar as calendar


class Operations(unittest.TestCase):
    sql = classmethod(old.Workflow.sql.__func__)
    call, read, approve = old.Workflow.call, old.Workflow.read, old.Workflow.approve
    doc, send, preview = orders.Orders.doc, orders.Orders.send, orders.Orders.preview
    stock_snapshot = calendar.Calendar.stock_snapshot

    @classmethod
    def setUpClass(cls):
        old.Workflow.setUpClass.__func__(cls)
        for name in ("08_confirmed_work.sql", "09_optional_opening.sql"):
            cls.sql((old.ROOT / "supabase" / name).read_text())
        api = cls(methodName="test_pending")
        receipt = api.doc("2023-12-01", "QA-legacy", "440/60", 2)
        receipt["customer"] = "QA legacy"
        api.send(receipt)
        api.approve(receipt["work_date"])
        cls.legacy_receipt = receipt
        cls.sql(
            "update warehouse_master.items set qty=case name when 'QA-1' then 20 when 'QA-2' then 3 else null end where name in ('QA-1','QA-2','QA-3')"
        )
        before = api.stock_snapshot()
        cls.sql((old.ROOT / "supabase/10_stock_operations.sql").read_text())
        assert before == api.stock_snapshot()

    def basic(self, day, name, n, category="sale", method="직납", **options):
        d = old.Workflow.doc(self, day, name, n, cat=category, method=method)
        d["schema_version"] = 2
        return {**d, **options}

    def availability(self, name):
        row = next(
            r
            for r in self.call("wm8_inventory", name, actor=old.STAFF)["rows"]
            if r["name"] == name
        )
        return (row["qty"], row["waiting"], row["available"], row["shortage"])

    def test_pending(self):
        day = "2023-11-04"
        name = "QA-1"
        doc = self.basic(day, name, 6)
        self.send(doc)
        self.assertEqual(self.availability(name), (20, 6, 14, 0))
        self.assertTrue(self.send(doc)["duplicate"])
        row = self.read(day)["rows"][0]
        self.call("wm2_pick", row["id"], row["rev"], True)
        self.assertEqual(self.availability(name), (20, 6, 14, 0))
        row = self.read(day)["rows"][0]
        self.call(
            "wm3_review",
            row["id"],
            row["rev"],
            row["item_id"],
            4,
            row["method"],
            row["customer"],
            "ready",
            "시험 정정",
            4,
            4,
        )
        self.assertEqual(self.availability(name), (20, 4, 16, 0))
        # A future internal instruction reserves immediately; the non-stock accessory does not.
        other = self.basic("2042-11-03", name, 2, "production_out")
        other["lines"].append(
            dict(
                line_id="B",
                raw_name="손잡이",
                qty=2,
                standard_name="손잡이",
                match_basis="피킹 전용 확정",
                stock_managed=False,
                pick_required=True,
                stock_qty=0,
                pick_qty=2,
            )
        )
        sent = self.send(other)
        self.assertEqual(self.availability(name), (20, 6, 14, 0))
        self.assertEqual(
            sorted(
                r["pick_qty"]
                for r in self.call("wm8_picking", "2042-11-03")["rows"]
                if r["document_id"] == sent["id"]
            ),
            [2, 2],
        )
        self.call("wm3_cancel", sent["id"], "격리 시험 취소")
        self.assertEqual(self.availability(name), (20, 4, 16, 0))
        self.assertFalse(
            any(
                r["document_id"] == sent["id"]
                for r in self.call("wm8_picking", "2042-11-03")["rows"]
            )
        )
        state = self.call("wm8_day", day)
        request = str(uuid.uuid4())
        self.call("wm2_close", day, state["stamp"], request)
        self.assertTrue(
            self.call("wm2_close", day, state["stamp"], request)["duplicate"]
        )
        self.assertEqual(self.availability(name), (16, 0, 16, 0))

    def test_superseded_and_short(self):
        day = "2023-11-05"
        name = "QA-2"
        d = self.basic(day, name, 6)
        self.send(d)
        changed = {
            **d,
            "document_id": d["document_id"] + "/2",
            "version": 2,
            "replaces": d["document_id"],
            "change_type": "revision",
            "lines": [{**d["lines"][0], "qty": 5}],
        }
        self.send(changed)
        self.assertTrue(self.send(changed)["duplicate"])
        self.assertEqual(self.availability(name), (3, 5, 0, 2))
        self.assertEqual(self.availability("QA-3"), (None, 0, None, None))
        self.assertIn(self.read(day)["rows"][0]["id"], self.read(day)["shortages"])

    def test_unchanged_availability_at_approval_and_held_instructions(self):
        name = "QA-8"
        day = "2023-11-16"
        self.sql("update warehouse_master.items set qty=20 where name='QA-8'")
        d = self.basic(day, name, 6)
        self.send(d)

        def disposition(state):
            row = self.read(day)["rows"][0]
            self.call(
                "wm3_review",
                row["id"],
                row["rev"],
                row["item_id"],
                6,
                row["method"],
                row["customer"],
                state,
                "격리 검증",
                6,
                6,
            )

        disposition("hold")
        self.assertEqual(self.availability(name), (20, 0, 20, 0))
        disposition("ready")
        self.assertEqual(self.availability(name), (20, 6, 14, 0))
        self.approve(day)
        self.assertEqual(self.availability(name), (14, 0, 14, 0))

    def test_overlapping_orders_are_not_assigned_by_date(self):
        dates = ["2023-11-18", "2023-11-19"]
        for ref in ["첫 주문", "다른 주문"]:
            r = self.doc(dates[0], "QA-DUP", "440/60", 2)
            r.update(order_customer="복수 주문사", order_ref=ref)
            self.send(r)
        self.approve(dates[0])
        out = self.doc(dates[1], "QA-DUP", "440/60", 2, "sale")
        out["customer"] = "복수 주문사"
        out["lines"][0]["remarks"] = "11/18 생산입고 건"
        self.send(out)
        status = self.call("wm8_orders")
        self.assertTrue(
            any(x["case_key"] == out["case_id"] for x in status["unassigned"])
        )
        self.assertEqual(
            [x["waiting"] for x in status["rows"] if x["customer"] == "복수 주문사"],
            [0, 0],
        )

    def test_order_components(self):
        buyer = "QA 세트"
        ref = "확정 주문 A"
        models = [("QA-H01", "finished"), ("QA-SA01", "part")]

        def docs(day, n, outgoing=False, customer=buyer, order=ref):
            cat = "sale" if outgoing else "production_in"
            d = self.doc(day, models[0][0], "440/60", n, cat)
            d.update(order_ref=order, order_customer=customer, customer=customer)
            d["lines"] = [
                {**self.doc(day, m, "440/60", n, cat, k)["lines"][0], "line_id": m}
                for m, k in models
            ]
            if outgoing:
                d.update(method="방문", ship_to="공통 받는 곳")
                d["lines"][1]["ship_to"] = "구성품 수령처"
            return d

        def balances(full=False):
            return sorted(
                (r["received"], r["waiting"], r["shipped"], r["remaining"], r["unit"])
                for r in self.call("wm8_orders", full, actor=old.STAFF)["rows"]
                if r["order_ref"] == ref and r["customer"] == buyer
            )

        prep = docs("2023-11-06", 14)
        self.send(prep)
        self.assertEqual(balances(), [])
        self.approve(prep["work_date"])
        for customer, order in [(buyer, "다른 주문"), ("QA 다른 거래처", ref)]:
            d = docs("2023-11-07", 2, customer=customer, order=order)
            self.send(d)
        self.approve("2023-11-07")
        d = docs("2023-11-08", 10, True)
        self.send(d)
        self.assertEqual(
            [x["ship_to"] for x in self.preview(d)["registration"]["lines"]],
            ["공통 받는 곳", "구성품 수령처"],
        )
        tail = docs("2023-11-09", 4, True)
        self.send(tail)
        self.assertTrue(self.send(tail)["duplicate"])

        def expected(pending, posted):
            return sorted((14, pending, posted, 14 - posted, u) for u in ("대", "개"))

        self.assertEqual(balances(), expected(14, 0))
        self.approve(d["work_date"])
        self.assertEqual(balances(), expected(4, 10))
        self.approve(tail["work_date"])
        self.assertEqual(balances(), [])
        self.assertEqual(balances(True), expected(0, 14))
        other = [
            r
            for r in self.call("wm8_orders")["rows"]
            if r["customer"] in (buyer, "QA 다른 거래처")
        ]
        self.assertEqual([(r["remaining"], r["shipped"]) for r in other], [(2, 0)] * 4)

    def test_legacy_evidence_and_binding(self):
        d = self.doc("2023-12-02", "QA-legacy", "440/60", 1, "sale")
        d["customer"] = "(주)QA legacy"
        d["lines"][0]["remarks"] = "12/1 생산입고한 제품"
        self.send(d)

        def order():
            return next(
                r
                for r in self.call("wm8_orders")["rows"]
                if r["order_ref"] == self.legacy_receipt["case_id"]
            )

        self.assertEqual(order()["waiting"], 1)
        missing = self.doc("2023-12-03", "QA-legacy", "440/60", 1, "sale")
        missing["customer"] = d["customer"]
        self.send(missing)
        un = next(
            r
            for r in self.call("wm8_orders")["unassigned"]
            if r["case_key"] == missing["case_id"]
        )
        args = (un["id"], un["stamp"], "QA legacy", self.legacy_receipt["case_id"])
        self.assertIn(
            "WM_READ_ONLY",
            self.call("wm8_bind_order", *args, actor=old.STAFF, fail=True),
        )
        self.assertIn(
            "WM8_ORDER",
            self.call("wm8_bind_order", *args[:2], "다른 거래처", args[3], fail=True),
        )
        unchanged = self.stock_snapshot()
        self.call("wm8_bind_order", *args)
        self.call("wm8_bind_order", *args)
        self.assertEqual(order()["waiting"], 2)
        self.assertEqual(unchanged, self.stock_snapshot())
        self.assertFalse(
            any(r["id"] == un["id"] for r in self.call("wm8_orders")["unassigned"])
        )

    def test_sales_all_posted_rows_and_methods(self):
        day = "2023-11-11"
        d = self.basic(day, "QA-10", 1)
        modes = ["직납", "대신화물", "방문", "퀵", "퀵·용차", "용차", "화물"]
        d["lines"] = [
            dict(
                line_id=str(i),
                raw_name="QA-" + str(10 + i),
                qty=1,
                method=modes[i % 7],
                customer="QA 구매",
                ship_to="별도 수령",
            )
            for i in range(55)
        ]
        d["lines"][0].pop("ship_to")
        d["lines"][0]["remarks"] = "받는 곳 별도 수령. 오전 9시 출발."
        self.send(d)
        self.assertFalse(self.call("wm8_sales", {"from": day, "to": day})["rows"])
        self.assertEqual(self.approve(day)["count"], 55)
        sales = self.call("wm8_sales", {"from": day, "to": day}, actor=old.STAFF)
        self.assertEqual(len(sales["rows"]), 55)
        self.assertFalse(sales["more"])
        self.assertEqual(set(r["ship_group"] for r in sales["rows"]), set(modes))
        self.assertTrue(all(r["ship_to"] == "별도 수령" for r in sales["rows"]))
        self.assertEqual(
            self.call("wm8_sales", {"from": day, "to": day, "customer": "다른곳"})[
                "rows"
            ],
            [],
        )
        self.assertIn(
            "permission denied", self.call("wm8_inventory", actor=None, fail=True)
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
