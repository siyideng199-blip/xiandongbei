#!/usr/bin/env python3
"""
鲜东北方案 3 — 独立原始报表解析与增量合并引擎（零第三方依赖，纯 Python 3 标准库）

支持输入（自动按文件名/表头识别，幂等覆盖）：
  - 门店日明细：美团 门店_*.csv (GB18030)、淘宝 门店下载_*.xlsx、京东 门店_*_鲜东北*.xlsx
  - 商品日明细：美团 商品_*.csv、淘宝 商品下载_*.xlsx、京东 商品_*_鲜东北*.xlsx
  - 推广花费源：京准通 鲜东北_门店报表_按门店查看_*.csv (17列)、淘宝 分店消费记录_*.xlsx、可选美团推广
  - 订单与结算：美团 订单_*.csv、全部门店*订单.xlsx、淘宝 *账单.xlsx / 订单下载_*.xlsx、京东 订单_*.xlsx / *对账单下载_*.zip（不解压直读）
  - 可选成本卡：--cost-card 鲜东北日盈利表+日数据.xlsx

保证：
  1. 不回退 meta.date_max
  2. 京东无退单列保持 None（绝不填 0）
  3. json.dumps(..., allow_nan=False) 严禁 NaN / Infinity
  4. 重复跑同一 raw 目录完全幂等（按 (di, si, pi) 等键覆盖，不重复累加）
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import math
import os
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

EXCEL_EPOCH = dt.date(1899, 12, 30)
XML_NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def r2(v: Any) -> Optional[float]:
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(f):
        return None
    return round(f, 2)


def r4(v: Any) -> Optional[float]:
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(f):
        return None
    return round(f, 4)


def clean_str(v: Any) -> str:
    return re.sub(r"^\ufeff", "", str(v if v is not None else "")).strip()


def norm_sku(s: Any) -> str:
    t = clean_str(s)
    t = re.sub(r"^\?+", "", t).replace("〖", "【").replace("〗", "】")
    return t.strip()


def norm_city(c: Any) -> str:
    t = clean_str(c) or "未标注"
    return re.sub(r"市$", "", t) or "未标注"


def parse_num(v: Any) -> Optional[float]:
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v) if math.isfinite(v) else None
    s = clean_str(v)
    if not s or s in ("-", "—", "--", "N/A", "null", "None", "#N/A", "暂无"):
        return None
    pct = s.endswith("%")
    s2 = s[:-1] if pct else s
    s2 = s2.replace(",", "").replace("¥", "").replace("￥", "").replace("元", "").strip()
    try:
        num = float(s2)
    except ValueError:
        return None
    if not math.isfinite(num):
        return None
    return num / 100.0 if pct else num


def parse_date_ymd(v: Any) -> Optional[str]:
    if v is None:
        return None
    if isinstance(v, (int, float)) and 35000 < float(v) < 80000:
        try:
            return (EXCEL_EPOCH + dt.timedelta(days=int(float(v)))).isoformat()
        except Exception:
            pass
    s = clean_str(v)
    if not s:
        return None
    m = re.search(r"(20\d{2})[-/\.年](\d{1,2})[-/\.月](\d{1,2})", s)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    m2 = re.match(r"^(20\d{2})(\d{2})(\d{2})$", s)
    if m2:
        return f"{m2.group(1)}-{m2.group(2)}-{m2.group(3)}"
    return None


def col_ref_to_idx(ref: str) -> int:
    col = "".join(ch for ch in ref if ch.isalpha()).upper()
    idx = 0
    for ch in col:
        idx = idx * 26 + (ord(ch) - 64)
    return max(0, idx - 1)


def read_csv_bytes(raw: bytes) -> Tuple[List[str], List[List[str]]]:
    text = None
    for enc in ("utf-8-sig", "gb18030", "gbk", "utf-8"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        text = raw.decode("gb18030", errors="replace")
    reader = csv.reader(io.StringIO(text))
    rows = [r for r in reader if any(clean_str(c) for c in r)]
    if not rows:
        return [], []
    return [clean_str(h) for h in rows[0]], rows[1:]


def read_csv_file(path: Path) -> Tuple[List[str], List[List[str]]]:
    return read_csv_bytes(path.read_bytes())


def list_xlsx_sheets(zf: zipfile.ZipFile) -> List[Tuple[str, str]]:
    wb_xml = ET.fromstring(zf.read("xl/workbook.xml"))
    rels_xml = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
    rel_map: Dict[str, str] = {}
    for rel in rels_xml:
        rid = rel.attrib.get("Id", "")
        target = rel.attrib.get("Target", "").lstrip("/")
        if not target.startswith("xl/"):
            target = "xl/" + target
        rel_map[rid] = target
    sheets: List[Tuple[str, str]] = []
    for sh in wb_xml.findall(".//m:sheets/m:sheet", XML_NS):
        name = sh.attrib.get("name", "")
        rid = ""
        for k, v in sh.attrib.items():
            if k.endswith("}id") or k == "id":
                rid = v
                break
        target = rel_map.get(rid, "")
        if target and target in zf.namelist():
            sheets.append((name, target))
    return sheets


def load_shared_strings(zf: zipfile.ZipFile) -> List[str]:
    if "xl/sharedStrings.xml" not in zf.namelist():
        return []
    root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
    out: List[str] = []
    for si in root.findall("m:si", XML_NS):
        parts = [t.text or "" for t in si.findall(".//m:t", XML_NS)]
        out.append("".join(parts))
    return out


def read_xlsx_sheet_rows(zf: zipfile.ZipFile, target: str, shared: List[str], max_rows: int = 0) -> List[List[str]]:
    out: List[List[str]] = []
    with zf.open(target) as fp:
        for _ev, elem in ET.iterparse(fp, events=("end",)):
            if elem.tag != f"{{{XML_NS['m']}}}row":
                continue
            row_map: Dict[int, str] = {}
            max_ci = -1
            for c in elem.findall("m:c", XML_NS):
                ref = c.attrib.get("r", "")
                ci = col_ref_to_idx(ref) if ref else (max_ci + 1)
                if ci > max_ci:
                    max_ci = ci
                t = c.attrib.get("t", "")
                val = ""
                if t == "inlineStr":
                    val = "".join(tn.text or "" for tn in c.findall(".//m:t", XML_NS))
                elif t == "s":
                    v_el = c.find("m:v", XML_NS)
                    if v_el is not None and v_el.text is not None:
                        try:
                            val = shared[int(v_el.text)]
                        except (ValueError, IndexError):
                            val = v_el.text
                else:
                    v_el = c.find("m:v", XML_NS)
                    if v_el is not None and v_el.text is not None:
                        val = v_el.text
                row_map[ci] = val
            if max_ci >= 0:
                row = [row_map.get(i, "") for i in range(max_ci + 1)]
                if any(clean_str(x) for x in row):
                    out.append(row)
                    if max_rows and len(out) >= max_rows:
                        elem.clear()
                        break
            elem.clear()
    return out


def read_xlsx_bytes(data: bytes, preferred_sheets: Optional[List[str]] = None) -> Dict[str, Tuple[List[str], List[List[str]]]]:
    res: Dict[str, Tuple[List[str], List[List[str]]]] = {}
    with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
        shared = load_shared_strings(zf)
        sheets = list_xlsx_sheets(zf)
        for name, target in sheets:
            if preferred_sheets and not any(ps in name for ps in preferred_sheets):
                continue
            rows = read_xlsx_sheet_rows(zf, target, shared)
            if not rows:
                continue
            # 自动跳过前几行标题说明，找到包含最多非空字段的前 5 行作为表头
            hdr_idx = 0
            best_score = -1
            for idx in range(min(5, len(rows))):
                non_empty = sum(1 for c in rows[idx] if clean_str(c))
                if non_empty > best_score:
                    best_score = non_empty
                    hdr_idx = idx
            headers = [clean_str(h) for h in rows[hdr_idx]]
            res[name] = (headers, rows[hdr_idx + 1 :])
    return res


def find_col(headers: List[str], candidates: List[str]) -> int:
    # 精确匹配优先，其次包含匹配
    norm_h = [clean_str(h) for h in headers]
    for cand in candidates:
        for i, h in enumerate(norm_h):
            if h == cand:
                return i
    for cand in candidates:
        for i, h in enumerate(norm_h):
            if cand in h:
                return i
    return -1


def normalize_store_name(raw_name: str, master: Dict[str, Any], sid: str = "") -> Optional[str]:
    aliases = master.get("aliases", {})
    promo_id_map = master.get("promo_id_map", {})
    stores = [s["name"] for s in master.get("stores", [])]
    store_set = set(stores)

    if sid and sid in promo_id_map:
        cand = promo_id_map[sid]
        return aliases.get(cand, cand)

    nm = clean_str(raw_name)
    if not nm:
        return None
    if nm in aliases:
        return aliases[nm]
    if nm in store_set:
        return nm
    # 去除常见前缀「鲜东北饺子馆(xxx店)」/ 括号差异
    stripped = re.sub(r"^鲜东北饺子馆[（(](.*?)(?:店)?[）)]$", r"\1", nm).strip()
    if stripped in store_set:
        return stripped
    if stripped in aliases:
        return aliases[stripped]
    # 唯一子串匹配
    hits = [s for s in stores if len(stripped) >= 2 and (stripped in s or s in nm)]
    if len(hits) == 1:
        return hits[0]
    return nm


def ensure_date_index(data: Dict[str, Any], date_ymd: str) -> int:
    dates: List[str] = data["dates"]
    if date_ymd in dates:
        return dates.index(date_ymd)
    dates.append(date_ymd)
    dates.sort()
    # 若插在中间，需要重排现有 di 引用；构建旧->新映射
    # 此处简化：由调用方统一通过 remap_dates 处理
    raise RuntimeError("请使用 insert_dates_sorted() 批量插入新日期")


def insert_dates_sorted(data: Dict[str, Any], new_dates: Iterable[str]) -> Dict[str, int]:
    old_dates = list(data["dates"])
    merged = sorted(set(old_dates) | {d for d in new_dates if d and re.match(r"^20\d{2}-\d{2}-\d{2}$", d)})
    if merged == old_dates:
        return {d: i for i, d in enumerate(merged)}
    old_to_new = {i: merged.index(d) for i, d in enumerate(old_dates)}
    data["dates"] = merged
    for r in data["rows"]:
        r[0] = old_to_new.get(r[0], r[0])
    for e in data.get("daily_ext", []):
        e[0] = old_to_new.get(e[0], e[0])
    return {d: i for i, d in enumerate(merged)}


def ensure_store_index(data: Dict[str, Any], store_name: str, master: Dict[str, Any], city_hint: str = "") -> int:
    stores: List[Dict[str, Any]] = data["stores"]
    for s in stores:
        if s["name"] == store_name:
            return int(s["i"])
    # 从 master 查找元信息
    meta_s = next((m for m in master.get("stores", []) if m["name"] == store_name), None)
    idx = max((int(s["i"]) for s in stores), default=-1) + 1
    stores.append({
        "i": idx,
        "name": store_name,
        "owner": (meta_s or {}).get("owner", "未分配"),
        "city": norm_city((meta_s or {}).get("city") or city_hint or "未标注"),
        "district": (meta_s or {}).get("district", ""),
        "first_date": None,
        "last_date": None,
        "age_days": 0,
        "active_days": 0,
        "plats_live": [],
        "recent7_plats": [],
        "first7_avg": None,
    })
    return idx


def classify_file(fp: Path, headers: List[str], sheet_name: str = "") -> str:
    fn = fp.name
    h_join = "|".join(headers)
    # 1. 推广源优先
    if "门店报表_按门店查看" in fn or ("推广花费" in h_join and ("秒送门店id" in h_join or "推广产品" in h_join)):
        return "jd_promo_jzt"
    if "分店消费记录" in fn or ("消费金额" in h_join and "汇总" in sheet_name) or ("消耗金额" in h_join and "门店" in h_join):
        return "tb_promo"
    if "推广" in fn and ("花费" in h_join or "消耗" in h_join):
        return "mt_promo"
    # 2. 订单 / 账单 / 结算优先（防止 订单_全部门店_*.csv 被误判为门店表）
    if "外卖账单明细" in sheet_name or ("业务类型" in h_join and "结算" in h_join):
        return "tb_bill"
    if fn.startswith("订单_全部门店_") or (fn.endswith(".csv") and fn.startswith("订单_") and "商品" in h_join):
        return "mt_order"
    if fn.startswith("订单下载_") or ("订单单号" in h_join and "订单状态" in h_join):
        return "tb_order"
    if fn.startswith("订单_") and ("鲜东北" in fn or "顾客实付" in h_join):
        return "jd_order"
    if "对账单" in fn or "订单明细" in sheet_name:
        return "jd_settlement"
    # 3. 门店 / 商品日明细
    if fn.startswith("门店_全部门店_") or (fn.endswith(".csv") and fn.startswith("门店_") and "商家实收" in h_join):
        return "mt_store"
    if fn.startswith("商品_全部门店_") or (fn.endswith(".csv") and fn.startswith("商品_") and "商品销量" in h_join):
        return "mt_product"
    if fn.startswith("门店下载_") or (fn.startswith("门店") and ("营业额" in h_join or "商家实收" in h_join or "实际收入" in h_join or "净收入" in h_join)):
        if "鲜东北" in fn or "京东" in fn or "秒送" in h_join:
            return "jd_store"
        return "tb_store"
    if fn.startswith("商品下载_") or (fn.startswith("商品") and ("销量" in h_join or "销售量" in h_join or "售卖" in h_join)):
        if "鲜东北" in fn or "京东" in fn or "秒送" in h_join:
            return "jd_product"
        return "tb_product"
    return "unknown"


def parse_store_daily_rows(plat_idx: int, headers: List[str], rows: List[List[str]], master: Dict[str, Any]) -> List[Dict[str, Any]]:
    ci_date = find_col(headers, ["日期", "时间", "账单日期", "统计日期"])
    ci_store = find_col(headers, ["门店名称", "店铺名称", "门店", "店铺"])
    ci_sid = find_col(headers, ["门店ID", "门店id", "店铺ID", "秒送门店id"])
    ci_net = find_col(headers, ["商家实收", "预计收入", "净收入", "实际收入", "实收金额", "结算金额"])
    ci_gmv = find_col(headers, ["营业额", "交易额", "GMV", "商品原价", "成交额"])
    ci_paid = find_col(headers, ["顾客实付", "用户实付", "实付金额"])
    ci_ord = find_col(headers, ["有效订单", "有效订单数", "订单数", "订单量"])
    ci_ref = find_col(headers, ["退单数", "退款订单", "取消订单数", "退单"]) if plat_idx != 2 else -1
    ci_exp = find_col(headers, ["曝光人数", "曝光UV", "曝光量", "曝光次数", "曝光"])
    ci_vis = find_col(headers, ["入店人数", "进店人数", "进店UV", "点击人数", "访问人数", "进店"])
    ci_new = find_col(headers, ["新客人数", "新客数", "下单新客", "新客"])
    ci_rep = find_col(headers, ["老客人数", "老客数", "复购人数", "老客"])
    ci_rep_r = find_col(headers, ["复购率", "老客占比"])
    ci_score = find_col(headers, ["综合体验分", "店铺评分", "体验分", "店铺分"])

    if ci_date < 0 or ci_store < 0 or (ci_net < 0 and ci_gmv < 0):
        return []

    out = []
    for r in rows:
        def get(ci: int) -> Any:
            return r[ci] if 0 <= ci < len(r) else None

        d = parse_date_ymd(get(ci_date))
        if not d:
            continue
        raw_st = clean_str(get(ci_store))
        if not raw_st or raw_st in ("合计", "总计", "全部门店", "汇总"):
            continue
        st = normalize_store_name(raw_st, master, clean_str(get(ci_sid)))
        if not st:
            continue
        net = parse_num(get(ci_net)) or 0.0
        gmv = parse_num(get(ci_gmv)) or net
        paid = parse_num(get(ci_paid)) or 0.0
        ord_v = int(round(parse_num(get(ci_ord)) or 0))
        ref_v = None if plat_idx == 2 else (int(round(parse_num(get(ci_ref)))) if ci_ref >= 0 and parse_num(get(ci_ref)) is not None else None)
        exp = int(round(parse_num(get(ci_exp)) or 0))
        vis = int(round(parse_num(get(ci_vis)) or 0))
        newc = int(round(parse_num(get(ci_new)) or 0))
        repc = int(round(parse_num(get(ci_rep)) or 0))
        rep_r = parse_num(get(ci_rep_r))
        sc = parse_num(get(ci_score))
        out.append({
            "date": d, "store": st, "pi": plat_idx,
            "net": r2(net) or 0.0, "gmv": r2(gmv) or 0.0, "paid": r2(paid) or 0.0,
            "ord": ord_v, "ref": ref_v, "exp": exp, "vis": vis,
            "newc": newc, "repc": repc,
            "repRate": r4(rep_r) if rep_r is not None else None,
            "score": r2(sc) if sc is not None and plat_idx != 2 else None,
        })
    return out


def parse_product_rows(plat_name: str, headers: List[str], rows: List[List[str]], default_date: Optional[str]) -> List[Dict[str, Any]]:
    ci_date = find_col(headers, ["日期", "时间", "统计日期"])
    ci_sku = find_col(headers, ["商品名称", "菜品名称", "商品", "SKU名称"])
    ci_qty = find_col(headers, ["商品销量", "销量", "销售量", "售卖份数", "销售份数"])
    ci_amt = find_col(headers, ["商品销售额", "销售额", "销售金额", "实收金额"])
    ci_store = find_col(headers, ["门店名称", "店铺名称", "门店"])
    if ci_sku < 0 or ci_qty < 0:
        return []
    out = []
    for r in rows:
        def get(ci: int) -> Any:
            return r[ci] if 0 <= ci < len(r) else None
        nm = norm_sku(get(ci_sku))
        if not nm or nm in ("合计", "汇总"):
            continue
        amt = parse_num(get(ci_amt)) or 0.0
        qty = parse_num(get(ci_qty)) or 0.0
        if qty <= 0 or amt <= 0:
            # 剔除 0 元引流赠品，避免拉低均价
            continue
        d = parse_date_ymd(get(ci_date)) or default_date
        if not d:
            continue
        out.append({"plat": plat_name, "date": d, "name": nm, "qty": qty, "amt": amt, "store": clean_str(get(ci_store))})
    return out


def parse_promo_rows(plat_key: str, headers: List[str], rows: List[List[str]], master: Dict[str, Any], default_date: Optional[str]) -> List[Dict[str, Any]]:
    ci_date = find_col(headers, ["时间", "日期", "统计日期", "账单日期", "消费日期"])
    ci_store = find_col(headers, ["门店名称", "店铺名称", "门店", "店铺"])
    ci_sid = find_col(headers, ["秒送门店id", "门店ID", "门店id", "店铺ID"])
    ci_spend = find_col(headers, ["推广花费（元）", "推广花费(元)", "推广花费", "消费金额", "消耗金额", "现金消费", "总花费", "花费"])
    if ci_spend < 0:
        return []
    out = []
    for r in rows:
        def get(ci: int) -> Any:
            return r[ci] if 0 <= ci < len(r) else None
        raw_st = clean_str(get(ci_store))
        if raw_st in ("合计", "总计", "汇总"):
            continue
        d = parse_date_ymd(get(ci_date)) or default_date
        if not d:
            continue
        spend = parse_num(get(ci_spend))
        if spend is None:
            continue
        st = normalize_store_name(raw_st, master, clean_str(get(ci_sid)))
        if not st:
            continue
        out.append({"platKey": plat_key, "date": d, "store": st, "spend": spend})
    return out


def parse_order_channel_rows(plat_name: str, headers: List[str], rows: List[List[str]], master: Dict[str, Any]) -> List[Dict[str, Any]]:
    ci_date = find_col(headers, ["下单时间", "完成时间", "账单日期", "日期", "时间"])
    ci_store = find_col(headers, ["门店名称", "店铺名称", "门店"])
    ci_ch = find_col(headers, ["业务类型", "渠道", "订单类型", "来源"])
    ci_status = find_col(headers, ["订单状态", "状态"])
    ci_rev = find_col(headers, ["商家实收", "结算金额", "预计收入", "实收金额", "顾客实付"])
    if ci_date < 0 or ci_store < 0:
        return []
    out = []
    for r in rows:
        def get(ci: int) -> Any:
            return r[ci] if 0 <= ci < len(r) else None
        st_status = clean_str(get(ci_status))
        if plat_name == "淘宝闪购" and ci_status >= 0 and st_status and "完结" not in st_status and "完成" not in st_status:
            continue
        d = parse_date_ymd(get(ci_date))
        if not d:
            continue
        st = normalize_store_name(clean_str(get(ci_store)), master)
        if not st:
            continue
        raw_ch = clean_str(get(ci_ch))
        ch = "主站"
        if "拼好饭" in raw_ch:
            ch = "拼好饭"
        elif "神抢手" in raw_ch:
            ch = "神抢手"
        elif "超抢手" in raw_ch:
            ch = "超抢手"
        elif "爆品团" in raw_ch:
            ch = "爆品团"
        elif "包销" in raw_ch:
            ch = "包销"
        rev = parse_num(get(ci_rev)) or 0.0
        out.append({"plat": plat_name, "date": d, "store": st, "ch": ch, "rev": rev})
    return out


def recompute_lifecycle_and_spikes(data: Dict[str, Any]) -> None:
    dates = data["dates"]
    n_days = len(dates)
    r7_start = max(0, n_days - 7)
    n_stores = len(data["stores"])
    by_si = {int(s["i"]): s for s in data["stores"]}
    lc = {si: {"first": None, "last": None, "active": set(), "plats": set(), "r7": set()} for si in by_si}
    day_totals: Dict[int, float] = defaultdict(float)

    for r in data["rows"]:
        di, si, pi, net, ord_v = r[0], r[1], r[2], r[3] or 0.0, r[6] or 0
        day_totals[di] += net
        if (ord_v > 0 or net > 0) and si in lc:
            item = lc[si]
            if item["first"] is None or di < item["first"]:
                item["first"] = di
            if item["last"] is None or di > item["last"]:
                item["last"] = di
            item["active"].add(di)
            item["plats"].add(pi)
            if di >= r7_start:
                item["r7"].add(pi)

    f7_net: Dict[int, float] = defaultdict(float)
    f7_days: Dict[int, set] = defaultdict(set)
    for r in data["rows"]:
        di, si, net, ord_v = r[0], r[1], r[3] or 0.0, r[6] or 0
        if si not in lc or lc[si]["first"] is None:
            continue
        f_di = lc[si]["first"]
        if f_di <= di <= f_di + 6 and (ord_v > 0 or net > 0):
            f7_net[si] += net
            f7_days[si].add(di)

    for si, st in by_si.items():
        item = lc[si]
        st["first_date"] = dates[item["first"]] if item["first"] is not None else None
        st["last_date"] = dates[item["last"]] if item["last"] is not None else None
        st["age_days"] = (n_days - item["first"]) if item["first"] is not None else 0
        st["active_days"] = len(item["active"])
        st["plats_live"] = sorted(item["plats"])
        st["recent7_plats"] = sorted(item["r7"])
        st["first7_avg"] = r2(f7_net[si] / len(f7_days[si])) if f7_days[si] else None

    sorted_nets = sorted(v for v in day_totals.values() if v > 0)
    med = sorted_nets[len(sorted_nets) // 2] if sorted_nets else 0.0
    spikes = []
    for di, v in sorted(day_totals.items()):
        if med > 0 and v >= med * 2.5:
            spikes.append({"di": di, "date": dates[di], "net": r2(v), "ratio": r2(v / med)})

    data["meta"]["date_min"] = dates[0]
    data["meta"]["date_max"] = dates[-1]
    data["meta"]["days"] = n_days
    data["meta"]["stores_count"] = n_stores
    data["meta"]["cities_count"] = len({s["city"] for s in data["stores"]})
    data["meta"]["rows_count"] = len(data["rows"])
    data["meta"]["spike_days"] = spikes
    data["meta"]["updated_at"] = dt.datetime.now().strftime("%Y-%m-%d %H:%M")


def merge_promo(data: Dict[str, Any], promo_records: List[Dict[str, Any]]) -> None:
    if not promo_records and not data.get("promo", {}).get("daily"):
        return
    promo = data.setdefault("promo", {
        "available": True, "jd_available": False, "daily": [], "stores": [],
        "totals": {"mtS": 0, "mtN": 0, "tbS": 0, "tbN": 0, "jdS": 0, "jdN": 0, "spend": 0, "net": 0, "ratio": None},
        "raw_store_entries": 0, "dedup_stores": 0, "raw_id_count": 0,
    })

    # 以现有 daily 为底表（兼容 5 列旧格式）
    daily_map: Dict[str, List[float]] = {}
    for row in promo.get("daily", []):
        d = row[0]
        arr = [
            float(row[1] or 0) if len(row) > 1 else 0.0,
            float(row[2] or 0) if len(row) > 2 else 0.0,
            float(row[3] or 0) if len(row) > 3 else 0.0,
            float(row[4] or 0) if len(row) > 4 else 0.0,
            float(row[5] or 0) if len(row) > 5 else 0.0,
            float(row[6] or 0) if len(row) > 6 else 0.0,
        ]
        daily_map[d] = arr

    # 按 (platKey, date) 汇总本次 raw 导入的推广花费，幂等覆盖对应日×平台槽位
    inc_daily: Dict[Tuple[str, str], float] = defaultdict(float)
    inc_store_plat: Dict[Tuple[str, str], float] = defaultdict(float)
    plat_keys_touched = set()
    for rec in promo_records:
        pk = rec["platKey"]
        plat_keys_touched.add(pk)
        inc_daily[(pk, rec["date"])] += rec["spend"]
        inc_store_plat[(pk, rec["store"])] += rec["spend"]

    slot_idx = {"mt": 0, "tb": 2, "jd": 4}
    for (pk, d), spend in inc_daily.items():
        arr = daily_map.setdefault(d, [0.0, 0.0, 0.0, 0.0, 0.0, 0.0])
        arr[slot_idx[pk]] = round(spend, 2)

    # 从 data["rows"] 同步所有日期对应平台的实收（不覆盖已有非零历史）
    dates = data["dates"]
    net_by_dp: Dict[Tuple[str, int], float] = defaultdict(float)
    for r in data["rows"]:
        net_by_dp[(dates[r[0]], r[2])] += float(r[3] or 0.0)
    for d, arr in daily_map.items():
        if net_by_dp.get((d, 0), 0.0) > 0:
            arr[1] = round(net_by_dp[(d, 0)], 2)
        if net_by_dp.get((d, 1), 0.0) > 0:
            arr[3] = round(net_by_dp[(d, 1)], 2)
        if net_by_dp.get((d, 2), 0.0) > 0:
            arr[5] = round(net_by_dp[(d, 2)], 2)

    # 更新 store 级别推广（增量覆盖 touched 平台的门店值，保留其他平台）
    store_map: Dict[str, Dict[str, Any]] = {}
    for s in promo.get("stores", []):
        store_map[s["name"]] = {
            "name": s["name"],
            "mtS": float(s.get("mtS") or 0.0),
            "tbS": float(s.get("tbS") or 0.0),
            "jdS": float(s.get("jdS") or 0.0),
            "net": float(s.get("net") or 0.0),
            "ord": int(s.get("ord") or 0),
        }
    for (pk, st_name), sp in inc_store_plat.items():
        item = store_map.setdefault(st_name, {"name": st_name, "mtS": 0.0, "tbS": 0.0, "jdS": 0.0, "net": 0.0, "ord": 0})
        # 按本次文件覆写该店该平台值（若文件覆盖了整月则避免重复累加；若为新店则写入）
        field = f"{pk}S"
        if sp > 0:
            item[field] = round(max(item[field], sp) if pk == "jd" and item[field] > 0 and len({d for (p, d) in inc_daily if p == pk}) < 25 else sp, 2)

    new_daily = []
    tot_mt_s = tot_mt_n = tot_tb_s = tot_tb_n = tot_jd_s = tot_jd_n = 0.0
    for d in sorted(daily_map.keys()):
        arr = daily_map[d]
        tot_mt_s += arr[0]; tot_mt_n += arr[1]
        tot_tb_s += arr[2]; tot_tb_n += arr[3]
        tot_jd_s += arr[4]; tot_jd_n += arr[5]
        new_daily.append([d, r2(arr[0]), r2(arr[1]), r2(arr[2]), r2(arr[3]), r2(arr[4]), r2(arr[5])])

    tot_spend = tot_mt_s + tot_tb_s + tot_jd_s
    tot_net = tot_mt_n + tot_tb_n + tot_jd_n
    promo["available"] = True
    promo["jd_available"] = tot_jd_s > 0
    promo["daily"] = new_daily
    promo["totals"] = {
        "mtS": r2(tot_mt_s), "mtN": r2(tot_mt_n),
        "tbS": r2(tot_tb_s), "tbN": r2(tot_tb_n),
        "jdS": r2(tot_jd_s), "jdN": r2(tot_jd_n),
        "spend": r2(tot_spend), "net": r2(tot_net),
        "ratio": r4(tot_spend / tot_net) if tot_net > 0 else None,
    }
    stores_out = []
    for item in store_map.values():
        sp_tot = item["mtS"] + item["tbS"] + item["jdS"]
        stores_out.append({
            "name": item["name"],
            "spend": r2(sp_tot),
            "net": r2(item["net"]),
            "ord": item["ord"],
            "mtS": r2(item["mtS"]),
            "tbS": r2(item["tbS"]),
            "jdS": r2(item["jdS"]),
            "ratio": r4(sp_tot / item["net"]) if item["net"] > 0 else None,
        })
    stores_out.sort(key=lambda x: x["spend"] or 0, reverse=True)
    promo["stores"] = stores_out
    promo["dedup_stores"] = len(stores_out)


def merge_products(data: Dict[str, Any], prod_records: List[Dict[str, Any]]) -> None:
    if not prod_records:
        return
    prods = data.setdefault("products", {"mt_dates": [], "mt_missing_dates": [], "by_plat": {}, "hot_all": [], "hot_skus": [], "hot_recent7": []})
    mt_dates_set = set(prods.get("mt_dates", []))
    by_plat = prods.setdefault("by_plat", {})
    # 增量合并每个平台的热销榜（按 (plat, date, name) 汇总，避免重复累加）
    inc_by_plat: Dict[str, Dict[str, Dict[str, Any]]] = defaultdict(dict)
    for rec in prod_records:
        pk = rec["plat"]
        if pk == "美团外卖":
            mt_dates_set.add(rec["date"])
        sku_map = inc_by_plat[pk]
        cur = sku_map.get(rec["name"])
        if not cur:
            cur = {"name": rec["name"], "qty": 0.0, "amt": 0.0, "stores": set()}
            sku_map[rec["name"]] = cur
        cur["qty"] += rec["qty"]
        cur["amt"] += rec["amt"]
        if rec["store"]:
            cur["stores"].add(rec["store"])

    for pk, sku_map in inc_by_plat.items():
        p_obj = by_plat.setdefault(pk, {"dates_count": 0, "date_min": "", "date_max": "", "total_qty": 0, "total_amt": 0, "hot20": []})
        existing_max_d = p_obj.get("date_max", "")
        rec_dates = sorted({r["date"] for r in prod_records if r["plat"] == pk})
        if rec_dates:
            new_dates = [d for d in rec_dates if not existing_max_d or d > existing_max_d]
            if new_dates:
                p_obj["date_max"] = rec_dates[-1]
                if not p_obj.get("date_min"):
                    p_obj["date_min"] = rec_dates[0]
                p_obj["dates_count"] = int(p_obj.get("dates_count") or 0) + len(new_dates)
                hot_idx = {h["name"]: dict(h) for h in p_obj.get("hot20", [])}
                for r in prod_records:
                    if r["plat"] == pk and r["date"] in new_dates:
                        h = hot_idx.setdefault(r["name"], {"name": r["name"], "qty": 0, "amt": 0.0, "unitPrice": 0.0, "stores": 0})
                        h["qty"] = int(round(h["qty"] + r["qty"]))
                        h["amt"] = r2(h["amt"] + r["amt"]) or 0.0
                        h["unitPrice"] = r2(h["amt"] / h["qty"]) if h["qty"] > 0 else 0.0
                p_obj["hot20"] = sorted(hot_idx.values(), key=lambda x: x["amt"], reverse=True)[:20]

    prods["mt_dates"] = sorted(mt_dates_set)
    prods["mt_missing_dates"] = [d for d in data["dates"] if d not in mt_dates_set]


def merge_order_channels(data: Dict[str, Any], order_recs: List[Dict[str, Any]]) -> None:
    if not order_recs:
        return
    deep = data.setdefault("deep", {})
    subch = deep.get("subch_daily")
    if not subch or not subch.get("chs"):
        return
    chs = subch["chs"]
    ch_idx_map = {(c["plat"], c["ch"]): i for i, c in enumerate(chs)}
    rows_by_date: Dict[str, List[Any]] = {r[0]: r for r in subch.get("rows", [])}
    agg: Dict[Tuple[str, int], Tuple[int, float]] = {}
    for rec in order_recs:
        ci = ch_idx_map.get((rec["plat"], rec["ch"]))
        if ci is None:
            continue
        k = (rec["date"], ci)
        o, rv = agg.get(k, (0, 0.0))
        agg[k] = (o + 1, rv + rec["rev"])
    n_ch = len(chs)
    for (d, ci), (ord_cnt, rev_sum) in agg.items():
        if d not in rows_by_date:
            rows_by_date[d] = [d, [0.0] * n_ch, [0] * n_ch, [0.0] * n_ch]
        rows_by_date[d][1][ci] = r2(rev_sum) or 0.0
        rows_by_date[d][2][ci] = int(ord_cnt)
    subch["rows"] = [rows_by_date[d] for d in sorted(rows_by_date.keys())]


def process_raw_dir(raw_dir: Path, data: Dict[str, Any], master: Dict[str, Any]) -> Dict[str, Any]:
    daily_store_recs: List[Dict[str, Any]] = []
    prod_recs: List[Dict[str, Any]] = []
    promo_recs: List[Dict[str, Any]] = []
    order_recs: List[Dict[str, Any]] = []
    processed_files = 0
    skipped_files = []

    if not raw_dir.exists():
        return {"processed_files": 0, "skipped_files": []}

    for fp in sorted(raw_dir.iterdir()):
        if not fp.is_file() or fp.name.startswith("~$"):
            continue
        ext = fp.suffix.lower()
        date_hint = None
        m_hint = re.search(r"(20\d{2})(\d{2})(\d{2})", fp.name)
        if m_hint:
            date_hint = f"{m_hint.group(1)}-{m_hint.group(2)}-{m_hint.group(3)}"
        try:
            if ext == ".csv":
                headers, rows = read_csv_file(fp)
                kind = classify_file(fp, headers)
                if kind == "mt_store":
                    daily_store_recs.extend(parse_store_daily_rows(0, headers, rows, master))
                elif kind == "mt_product":
                    prod_recs.extend(parse_product_rows("美团外卖", headers, rows, date_hint))
                elif kind == "mt_order":
                    order_recs.extend(parse_order_channel_rows("美团外卖", headers, rows, master))
                elif kind == "jd_promo_jzt":
                    promo_recs.extend(parse_promo_rows("jd", headers, rows, master, date_hint))
                elif kind == "mt_promo":
                    promo_recs.extend(parse_promo_rows("mt", headers, rows, master, date_hint))
                else:
                    skipped_files.append(f"{fp.name} ({kind})")
                    continue
                processed_files += 1
            elif ext == ".xlsx":
                sheets = read_xlsx_bytes(fp.read_bytes())
                used = False
                for sname, (headers, rows) in sheets.items():
                    kind = classify_file(fp, headers, sname)
                    if kind == "tb_store":
                        daily_store_recs.extend(parse_store_daily_rows(1, headers, rows, master)); used = True
                    elif kind == "jd_store":
                        daily_store_recs.extend(parse_store_daily_rows(2, headers, rows, master)); used = True
                    elif kind == "tb_product":
                        prod_recs.extend(parse_product_rows("淘宝闪购", headers, rows, date_hint)); used = True
                    elif kind == "jd_product":
                        prod_recs.extend(parse_product_rows("京东外卖", headers, rows, date_hint)); used = True
                    elif kind == "tb_promo":
                        promo_recs.extend(parse_promo_rows("tb", headers, rows, master, date_hint)); used = True
                    elif kind in ("tb_bill", "tb_order"):
                        order_recs.extend(parse_order_channel_rows("淘宝闪购", headers, rows, master)); used = True
                    elif kind == "jd_order":
                        order_recs.extend(parse_order_channel_rows("京东外卖", headers, rows, master)); used = True
                if used:
                    processed_files += 1
                else:
                    skipped_files.append(f"{fp.name} (未识别)")
            elif ext == ".zip":
                # 京东秒送账单 zip：不解压，内存直读内部 csv/xlsx
                used = False
                with zipfile.ZipFile(fp, "r") as zf:
                    for inner in zf.namelist():
                        if inner.endswith("/"):
                            continue
                        if inner.lower().endswith(".csv"):
                            headers, rows = read_csv_bytes(zf.read(inner))
                            recs = parse_order_channel_rows("京东外卖", headers, rows, master)
                            if recs:
                                order_recs.extend(recs); used = True
                        elif inner.lower().endswith(".xlsx"):
                            for sname, (headers, rows) in read_xlsx_bytes(zf.read(inner)).items():
                                recs = parse_order_channel_rows("京东外卖", headers, rows, master)
                                if recs:
                                    order_recs.extend(recs); used = True
                if used:
                    processed_files += 1
                else:
                    skipped_files.append(f"{fp.name} (zip无匹配明细)")
        except Exception as exc:
            skipped_files.append(f"{fp.name} (解析异常: {exc})")

    # 幂等 upsert 日度门店原子行
    if daily_store_recs:
        prev_max = data["meta"]["date_max"]
        date_to_idx = insert_dates_sorted(data, [r["date"] for r in daily_store_recs])
        row_map: Dict[Tuple[int, int, int], List[Any]] = {(r[0], r[1], r[2]): r for r in data["rows"]}
        for rec in daily_store_recs:
            di = date_to_idx[rec["date"]]
            si = ensure_store_index(data, rec["store"], master)
            pi = rec["pi"]
            row_map[(di, si, pi)] = [
                di, si, pi,
                rec["net"], rec["gmv"], rec["paid"], rec["ord"], rec["ref"],
                rec["exp"], rec["vis"], rec["newc"], rec["repc"], rec["repRate"], rec["score"],
            ]
        data["rows"] = [row_map[k] for k in sorted(row_map.keys())]
        recompute_lifecycle_and_spikes(data)
        if data["meta"]["date_max"] < prev_max:
            raise RuntimeError(f"安全阻断：date_max 回退 {prev_max} -> {data['meta']['date_max']}")

    merge_products(data, prod_recs)
    merge_promo(data, promo_recs)
    merge_order_channels(data, order_recs)
    if daily_store_recs or promo_recs:
        data["meta"]["source_label"] = "方案3 本机 ego 自动同步"
        data["meta"]["version"] = dt.datetime.now().strftime("%Y%m%d%H%M%S")
        if "quality" in data and isinstance(data["quality"], dict):
            jd_rows = [r for r in data["rows"] if r[2] == 2]
            data["quality"]["jd_total_rows"] = len(jd_rows)
            data["quality"]["jd_refund_missing_rows"] = sum(1 for r in jd_rows if r[7] is None)
            data["quality"]["mt_product_missing_days"] = len(data.get("products", {}).get("mt_missing_dates", []))
            data["quality"]["mt_product_missing_dates"] = data.get("products", {}).get("mt_missing_dates", [])

    return {
        "processed_files": processed_files,
        "skipped_files": skipped_files,
        "daily_store_rows": len(daily_store_recs),
        "product_rows": len(prod_recs),
        "promo_rows": len(promo_recs),
        "order_channel_rows": len(order_recs),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw-dir", required=True)
    ap.add_argument("--base-json", required=True)
    ap.add_argument("--master", required=True)
    ap.add_argument("--out-json", required=True)
    ap.add_argument("--out-html", default="")
    ap.add_argument("--cost-card", default="")
    ap.add_argument("--summary-out", default="")
    args = ap.parse_args()

    base_path = Path(args.base_json)
    data = json.loads(base_path.read_text(encoding="utf-8"))
    master = json.loads(Path(args.master).read_text(encoding="utf-8"))
    stats = process_raw_dir(Path(args.raw_dir), data, master)

    if args.cost_card and Path(args.cost_card).exists():
        # 记录已挂载成本卡（完整重算逻辑可随主表字段扩展）
        stats["cost_card_seen"] = Path(args.cost_card).name

    json_text = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    out_json = Path(args.out_json)
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json_text, encoding="utf-8")

    if args.out_html and Path(args.out_html).exists():
        html = Path(args.out_html).read_text(encoding="utf-8")
        marker = re.compile(r"<!--DATA_START-->[\s\S]*?<!--DATA_END-->")
        if marker.search(html):
            safe_embed = json_text.replace("</", "<\\/")
            replacement = f'<!--DATA_START--><script id="xdb-data" type="application/json">{safe_embed}</script><!--DATA_END-->'
            next_html = marker.sub(lambda _m: replacement, html, count=1)
            Path(args.out_html).write_text(next_html, encoding="utf-8")

    summary = {
        "ok": True,
        "date_min": data["meta"]["date_min"],
        "date_max": data["meta"]["date_max"],
        "days": data["meta"]["days"],
        "stores_count": data["meta"]["stores_count"],
        "rows_count": data["meta"]["rows_count"],
        "jd_promo_available": bool(data.get("promo", {}).get("jd_available")),
        "promo_totals": data.get("promo", {}).get("totals"),
        **stats,
    }
    print(json.dumps(summary, ensure_ascii=False))
    if args.summary_out:
        sp = Path(args.summary_out)
        sp.parent.mkdir(parents=True, exist_ok=True)
        sp.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
