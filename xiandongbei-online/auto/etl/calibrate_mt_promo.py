# -*- coding: utf-8 -*-
"""独立校准 xiandongbei-online 12 月美团推广费（不改动 WorkBuddy 目录）。

口径：美团外卖商家后台「下载专区 -> 账户流水 -> 推广费流水」，
取 `类型 == "推广订单扣款"` 的金额绝对值，按 (日期, 门店ID) 汇总，
同日多份导出取当日合计最大的一份（防止单次导出窗口截断及重复累计）。

校准范围（严格幂等，自对账）：
  - promo.daily (2026-12 逐日 mtS)
  - promo.totals (mtS / spend / ratio) + promo.mt_dec_caliber 元信息
  - promo.stores (mtS / spend / ratio，按门店ID映射名增减)
  - profit.months (2026-12 promo / net，仅计入 daily.csv 2026-12 覆盖门店)
  - profit.weeks (重叠 2026-12 的周 promo / net)
  - profit.econ_stores & profit.econ_summary (按 econ_window 内 2026-12 日期增量重算)

用法：
  python calibrate_mt_promo.py
"""
import argparse
import csv
import json
import math
import re
import warnings
from collections import defaultdict
from pathlib import Path

import openpyxl

warnings.filterwarnings("ignore")

DEFAULT_ONLINE = Path(__file__).resolve().parent.parent.parent
DEFAULT_WD = Path(r"D:\软件\workbuddy\WorkBuddy工作文件\2026-11-06-21-01-47（数据看板）\品牌经营日看板")
DEFAULT_DL = Path(r"D:\软件\谷歌浏览器下载文件夹\谷歌下载文件夹")


def r2(v):
    return None if v is None else round(float(v), 2)


def r4(v):
    return None if v is None else round(float(v), 4)


def norm_store_name(raw_name, sid):
    rn = str(raw_name or sid or "").strip()
    if re.fullmatch(r"\d+", rn):
        return f"未映射门店 ({rn})"
    return rn


def load_daily_store_maps(daily_csv):
    id_to_name = {}
    dec_daily_stores = set()
    with open(daily_csv, encoding="utf-8-sig", newline="") as f:
        for r in csv.DictReader(f):
            sid = (r.get("store_id") or "").strip()
            sname = (r.get("store_name") or "").strip()
            dt = (r.get("date") or "")[:10]
            plat = (r.get("platform") or "").strip()
            if sid and sname:
                id_to_name[sid] = sname
            if dt.startswith("2026-12") and plat == "美团外卖" and sname:
                dec_daily_stores.add(sname)
    return id_to_name, dec_daily_stores


def load_promo_share_baseline(ps_path):
    """读取 WorkBuddy promo_share.js 中 2026-12 美团逐(日, 店名) 基准。"""
    txt = Path(ps_path).read_text(encoding="utf-8")
    data = json.loads(txt[txt.index("{"):txt.rindex("}") + 1])
    plats = data["meta"]["plats"]
    mt_idx = plats.index("美团外卖")
    name_map = {s["id"]: norm_store_name(s.get("name"), s["id"]) for s in data.get("stores", [])}
    old_by_ds = defaultdict(float)  # (date, sname) -> spend
    old_by_d = defaultdict(float)
    old_by_s = defaultdict(float)
    old_dec_tb_jd = 0.0
    for row in data["cube"]:
        dt, sid, pi, spend = row[0], row[1], row[2], float(row[3] or 0)
        if not dt.startswith("2026-12"):
            continue
        sn = name_map.get(sid, norm_store_name(None, sid))
        if pi == mt_idx:
            old_by_ds[(dt, sn)] += spend
            old_by_d[dt] += spend
            old_by_s[sn] += spend
        elif plats[pi] in ("淘宝闪购", "京东外卖"):
            old_dec_tb_jd += spend
    return old_by_ds, old_by_d, old_by_s, old_dec_tb_jd


def load_meituan_flow_dec(dl_dir, valid_dates, id_to_name):
    """扫描 DL 中含「推广费流水」sheet 的 xlsx，按日取合计最大的一份合并。"""
    day_pick = {}  # date -> (total, {sid: amt}, filename)
    files_used = []
    for f in sorted(Path(dl_dir).glob("*.xlsx")):
        if f.name.startswith("~$"):
            continue
        try:
            wb = openpyxl.load_workbook(f, read_only=True, data_only=True)
        except Exception:
            continue
        if "推广费流水" not in wb.sheetnames:
            wb.close()
            continue
        ws = wb["推广费流水"]
        ws.reset_dimensions()
        it = ws.iter_rows(values_only=True)
        try:
            hdr = [str(c).strip() if c else "" for c in next(it)]
        except StopIteration:
            wb.close()
            continue
        if not all(k in hdr for k in ("门店id", "日期", "类型", "金额(元)")):
            wb.close()
            continue
        si, di, ti, ai = hdr.index("门店id"), hdr.index("日期"), hdr.index("类型"), hdr.index("金额(元)")
        local = defaultdict(lambda: defaultdict(float))
        for row in it:
            if not row or len(row) <= max(si, di, ti, ai):
                continue
            if str(row[ti] or "").strip() != "推广订单扣款":
                continue
            dt = str(row[di] or "").strip()[:10]
            sid = str(row[si] or "").strip()
            if not dt.startswith("2026-12") or dt not in valid_dates or not sid:
                continue
            try:
                amt = abs(float(str(row[ai]).replace(",", "")))
            except Exception:
                continue
            if amt > 0:
                local[dt][sid] += amt
        wb.close()
        if local:
            files_used.append(f.name)
            for dt, stores in local.items():
                tot = sum(stores.values())
                cur = day_pick.get(dt)
                if cur is None or tot > cur[0] + 0.005:
                    day_pick[dt] = (tot, dict(stores), f.name)

    new_by_ds = defaultdict(float)
    new_by_d = {}
    new_by_s = defaultdict(float)
    for dt, (tot, stores, _fn) in day_pick.items():
        new_by_d[dt] = tot
        for sid, amt in stores.items():
            sn = id_to_name.get(sid) or norm_store_name(None, sid)
            new_by_ds[(dt, sn)] += amt
            new_by_s[sn] += amt
    return new_by_ds, new_by_d, new_by_s, files_used


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", default=str(DEFAULT_ONLINE / "data" / "latest.json"))
    ap.add_argument("--wd", default=str(DEFAULT_WD))
    ap.add_argument("--dl", default=str(DEFAULT_DL))
    args = ap.parse_args()

    json_path = Path(args.json)
    wd = Path(args.wd)
    dl = Path(args.dl)

    data = json.loads(json_path.read_text(encoding="utf-8"))
    if data.get("promo", {}).get("mt_dec_caliber", {}).get("applied"):
        print("[CAL-MT] latest.json 已应用美团 12 月账户流水校准，跳过重复执行。")
        return

    valid_dec_dates = {dt for dt in data.get("dates", []) if dt.startswith("2026-12")}
    id_to_name, dec_daily_stores = load_daily_store_maps(wd / "data" / "daily.csv")
    old_by_ds, old_by_d, old_by_s, old_dec_tb_jd = load_promo_share_baseline(wd / "web" / "dist" / "promo_share.js")
    new_by_ds, new_by_d, new_by_s, files_used = load_meituan_flow_dec(dl, valid_dec_dates, id_to_name)

    if not new_by_d:
        raise SystemExit(f"[CAL-MT] 未在 {dl} 找到含「推广费流水」的 2026-12 xlsx 文件")

    # 1. Raw verification
    new_total = sum(new_by_d.values())
    old_total = sum(old_by_d.values())
    s_1_13 = sum(v for k, v in new_by_d.items() if "2026-12-01" <= k <= "2026-12-13")
    sorted_days = sorted(new_by_d)
    print(f"[CAL-MT] 扫描到 {len(files_used)} 份推广费流水文件：{files_used}")
    print(f"[CAL-MT] 覆盖 {len(sorted_days)} 天 ({sorted_days[0]} ~ {sorted_days[-1]}): 合计 ¥{new_total:,.2f} (基准 ¥{old_total:,.2f}, 差额 {new_total - old_total:+,.2f})")
    print(f"[CAL-MT] 核验 12-01~12-13: ¥{s_1_13:,.2f} (预期 ¥39,970.17)")
    assert len(sorted_days) == 27 and sorted_days[0] == "2026-12-01" and sorted_days[-1] == "2026-12-27", \
        f"Expected 27 days 2026-12-01~2026-12-27, got {len(sorted_days)} ({sorted_days[0]}~{sorted_days[-1]})"
    assert abs(new_total - 111065.50) < 0.05, f"Unexpected 27d total: {new_total:.2f}"
    assert abs(s_1_13 - 39970.17) < 0.05, f"Unexpected 12-01~12-13 total: {s_1_13:.2f}"

    # Pre-calibration reconciliation check on profit.months["2026-12"]
    m12 = next((m for m in data["profit"]["months"] if m["key"] == "2026-12"), None)
    if m12 is None:
        raise SystemExit("[CAL-MT] latest.json 缺少 profit.months['2026-12']")
    ps_dec_all = old_total + old_dec_tb_jd
    diff_ps_profit = m12["promo"] - ps_dec_all
    print(f"[CAL-MT] 校准前对账: profit.months[12].promo=¥{m12['promo']:,.2f} vs promo_share(12月全平台)=¥{ps_dec_all:,.2f} (差异=¥{diff_ps_profit:,.2f})")
    assert abs(diff_ps_profit) <= 5000.0, f"Unexplained gap > ¥5,000 between profit.months[12].promo and promo_share: {diff_ps_profit:.2f}"

    # 2. Update promo.daily
    promo = data["promo"]
    for row in promo["daily"]:
        dt = row[0]
        if dt in new_by_d:
            row[1] = r2(new_by_d[dt])

    # 3. Update promo.totals
    pt = promo["totals"]
    pt["mtS"] = r2(sum(row[1] for row in promo["daily"]))
    pt["tbS"] = r2(sum(row[3] for row in promo["daily"]))
    pt["jdS"] = r2(sum(row[5] for row in promo["daily"]))
    pt["spend"] = r2(pt["mtS"] + pt["tbS"] + pt["jdS"])
    pt["ratio"] = r4(pt["spend"] / pt["net"]) if pt.get("net", 0) > 0 else None

    promo["mt_dec_caliber"] = {
        "applied": True,
        "source": "美团商家后台账户流水·推广费流水(推广订单扣款)",
        "days": len(sorted_days),
        "range": [sorted_days[0], sorted_days[-1]],
        "total": r2(new_total),
        "prev_total": r2(old_total),
        "delta": r2(new_total - old_total),
        "files_count": len(files_used),
    }

    # 4. Update promo.stores
    st_map = {s["name"]: s for s in promo["stores"]}
    all_dec_stores = set(old_by_s) | set(new_by_s)
    for sn in all_dec_stores:
        delta_s = new_by_s.get(sn, 0.0) - old_by_s.get(sn, 0.0)
        if abs(delta_s) < 1e-6:
            continue
        if sn in st_map:
            s = st_map[sn]
            s["mtS"] = r2(s["mtS"] + delta_s)
            s["spend"] = r2(s["mtS"] + s["tbS"] + s["jdS"])
            s["ratio"] = r4(s["spend"] / s["net"]) if s.get("net", 0) > 0 else None
        else:
            st_map[sn] = {
                "name": sn,
                "spend": r2(delta_s),
                "net": 0,
                "ord": 0,
                "mtS": r2(delta_s),
                "tbS": 0,
                "jdS": 0,
                "ratio": None,
            }
    promo["stores"] = sorted(st_map.values(), key=lambda x: -x["spend"])

    # Hard reconciliation checks on promo
    sum_daily_mt = sum(row[1] for row in promo["daily"])
    sum_store_mt = sum(s["mtS"] for s in promo["stores"])
    sum_store_sp = sum(s["spend"] for s in promo["stores"])
    assert abs(sum_daily_mt - pt["mtS"]) < 0.05, f"daily mtS mismatch: {sum_daily_mt:.2f} vs {pt['mtS']:.2f}"
    assert abs(sum_store_mt - pt["mtS"]) < 0.05, f"store mtS mismatch: {sum_store_mt:.2f} vs {pt['mtS']:.2f}"
    assert abs(sum_store_sp - pt["spend"]) < 0.05, f"store spend mismatch: {sum_store_sp:.2f} vs {pt['spend']:.2f}"
    print(f"[CAL-MT] promo 对账通过: 3个月美团=¥{pt['mtS']:,.2f}, 全平台=¥{pt['spend']:,.2f} ({pt['ratio']*100:.2f}%)")

    # 5. Update profit.months["2026-12"]
    # Covered delta: stores that exist in daily.csv for 2026-12 (excludes orphan/unmapped raw IDs if any)
    old_covered = sum(v for sn, v in old_by_s.items() if sn in dec_daily_stores)
    new_covered = sum(v for sn, v in new_by_s.items() if sn in dec_daily_stores)
    delta_covered = new_covered - old_covered
    orphan_new = new_total - new_covered
    orphan_old = old_total - old_covered
    print(f"[CAL-MT] 12月 covered 增量: old=¥{old_covered:,.2f} -> new=¥{new_covered:,.2f} (Δ=¥{delta_covered:+,.2f}); 未映射/无日明细店: old=¥{orphan_old:,.2f}, new=¥{orphan_new:,.2f}")

    # Check if any econ_stores have unmapped names — list difference
    unmapped_new = {sn: round(v, 2) for sn, v in new_by_s.items() if sn not in dec_daily_stores and v > 0}
    if unmapped_new:
        print(f"[CAL-MT] 未在 daily.csv 2026-12 美团中出现的门店: {unmapped_new}")

    old_m12_promo = m12["promo"]
    old_m12_net = m12["net"]
    m12["promo"] = r2(m12["promo"] + delta_covered)
    m12["net"] = r2(m12["gross"] - m12["promo"] - m12["fixed"])
    print(f"[CAL-MT] profit.months[2026-12]: promo ¥{old_m12_promo:,.2f} -> ¥{m12['promo']:,.2f} | net ¥{old_m12_net:,.2f} -> ¥{m12['net']:,.2f}")

    # 6. Update profit.weeks overlapping 2026-12
    for w in data["profit"].get("weeks", []):
        parts = [p.strip() for p in w.get("label", "").split("~")]
        if len(parts) != 2:
            continue
        w_start, w_end = parts
        if w_end < "2026-12-01" or w_start > "2026-12-31":
            continue
        delta_w = 0.0
        for dt in sorted_days:
            if w_start <= dt <= w_end:
                old_d_cov = sum(v for (d, sn), v in old_by_ds.items() if d == dt and sn in dec_daily_stores)
                new_d_cov = sum(v for (d, sn), v in new_by_ds.items() if d == dt and sn in dec_daily_stores)
                delta_w += (new_d_cov - old_d_cov)
        if abs(delta_w) > 0.005:
            w["promo"] = r2(w["promo"] + delta_w)
            w["net"] = r2(w["gross"] - w["promo"] - w["fixed"])

    # 7. Update profit.econ_stores and profit.econ_summary
    ew = data["profit"].get("econ_window") or {}
    win_from = ew.get("from", "2026-11-28")
    win_to = ew.get("to", "2026-12-27")
    econ_stores = data["profit"].get("econ_stores", [])
    econ_deltas = {}
    for es in econ_stores:
        sn = es["name"]
        d_store = 0.0
        for dt in sorted_days:
            if win_from <= dt <= win_to:
                d_store += new_by_ds.get((dt, sn), 0.0) - old_by_ds.get((dt, sn), 0.0)
        econ_deltas[sn] = d_store
        if abs(d_store) > 0.005:
            es["promo"] = r2(es["promo"] + d_store)
            es["net"] = r2(es["gross"] - es["promo"] - es["fixed"])
            ord_n = es["ord"] or 0
            es["unitNet"] = r2(es["net"] / ord_n) if ord_n > 0 else 0
            es["unitMargin"] = r2((es["gross"] - es["promo"]) / ord_n) if ord_n > 0 else 0
            if es["unitMargin"] > 0:
                be = int(round(es["fixed"] / es["unitMargin"]))
                es["breakevenOrd"] = be
                es["gapPct"] = round(((be - ord_n) / ord_n) * 100, 1) if ord_n > 0 else None
            else:
                es["breakevenOrd"] = None
                es["gapPct"] = None

    # Recompute quadrants & econ_summary
    med_ord = data["profit"]["econ_summary"]["medianOrders"]
    quad_cnt = {"明星店": 0, "规模待变现": 0, "小而美": 0, "待扭亏": 0}
    unit_nets = []
    loss_stores = 0
    loss_amount = 0.0
    extra_orders = 0
    tot_net = 0.0
    for es in econ_stores:
        hi = (es["ord"] or 0) >= med_ord
        prof = (es["net"] or 0) >= 0
        q = ("明星店" if prof else "规模待变现") if hi else ("小而美" if prof else "待扭亏")
        es["quad"] = q
        quad_cnt[q] += 1
        unit_nets.append(es["unitNet"] or 0)
        tot_net += es["net"] or 0
        if (es["net"] or 0) < 0:
            loss_stores += 1
            loss_amount += es["net"]
            if es.get("breakevenOrd") is not None and es["breakevenOrd"] > (es["ord"] or 0):
                extra_orders += es["breakevenOrd"] - (es["ord"] or 0)

    unit_nets.sort()
    n_u = len(unit_nets)
    med_un = unit_nets[n_u // 2] if n_u % 2 else (unit_nets[n_u // 2 - 1] + unit_nets[n_u // 2]) / 2
    old_es_net = data["profit"]["econ_summary"]["net"]
    data["profit"]["econ_summary"].update({
        "net": r2(tot_net),
        "lossStores": loss_stores,
        "lossAmount": r2(loss_amount),
        "medianUnitNet": r2(med_un),
        "extraOrdersNeeded": int(extra_orders),
        "quad": quad_cnt,
    })
    print(f"[CAL-MT] econ_stores ({win_from}~{win_to}): ΣΔpromo=¥{sum(econ_deltas.values()):+,.2f}, net ¥{old_es_net:,.2f} -> ¥{tot_net:,.2f}, lossStores={loss_stores}, quad={quad_cnt}")

    json_path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"[CAL-MT] 已写回校准后的 {json_path} ({json_path.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
