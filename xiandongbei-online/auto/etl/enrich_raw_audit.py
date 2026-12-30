#!/usr/bin/env python3
"""
鲜东北 V6 — 原始源表深度审计增强引擎（enrich_raw_audit.py）

直接读取本机原始导出报表（不依赖 WorkBuddy 预处理后的 web/dist/*.js）：
  1. 美团 86 列门店日明细 CSV (GB18030)
  2. 淘宝 124 列门店日明细 XLSX (sheet: data)
  3. 京东 29 列门店日明细 XLSX (sheet: 0)
  4. 京准通 17 列推广分门店 CSV (11月 + 12月)
  5. 淘宝推广分店消费记录 XLSX (sheet: 汇总数据，取每分店最新日期余额)
  6. 美团点金/涨单宝/场景稳定转化 & 淘宝斗金/魔方效率表
  7. 美团 12 月结算汇总信息、淘宝 12 月账单（含代运营佣金/推广账单/保障服务费/补发配送费/赔付扣款）、京东秒送对账单缓存（食安险/准时保+）
  8. 成本卡主表《鲜东北日盈利表+日数据.xlsx》（外卖成本卡、门店详情）、固定成本真值_持久.csv、订单级未匹配商品 CSV

输出：向 data/latest.json 幂等写入 compact 的 `raw_audit` 对象（严格 allow_nan=False，缺失字段保持 null），
并可选同步内嵌进 index.html 的 <!--DATA_START-->...<!--DATA_END-->。
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import glob
import json
import math
import os
import re
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import openpyxl
import pandas as pd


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


def to_int(v: Any) -> Optional[int]:
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(f):
        return None
    return int(round(f))


def clean_str(v: Any) -> str:
    return re.sub(r"^\ufeff", "", str(v if v is not None else "")).strip()


def clean_num_series(s: pd.Series) -> pd.Series:
    return pd.to_numeric(
        s.astype(str)
        .str.replace("%", "", regex=False)
        .str.replace(",", "", regex=False)
        .str.replace("¥", "", regex=False)
        .str.replace("￥", "", regex=False)
        .str.replace("元", "", regex=False)
        .str.strip(),
        errors="coerce",
    )


def parse_rmb(v: Any) -> float:
    if v is None:
        return 0.0
    if isinstance(v, (int, float)):
        return float(v) if math.isfinite(float(v)) else 0.0
    s = clean_str(v).replace(",", "").replace("¥", "").replace("￥", "").replace("元", "").strip()
    try:
        f = float(s)
        return f if math.isfinite(f) else 0.0
    except ValueError:
        return 0.0


def parse_cnt(v: Any) -> int:
    s = clean_str(v).replace(",", "").replace("笔", "").replace("单", "").strip()
    try:
        return int(round(float(s)))
    except ValueError:
        return 0


def read_csv_df(p: Path) -> pd.DataFrame:
    for enc in ("utf-8-sig", "gb18030", "gbk", "utf-8"):
        try:
            return pd.read_csv(p, encoding=enc, low_memory=False)
        except Exception:
            continue
    return pd.read_csv(p, encoding="gb18030", encoding_errors="replace", low_memory=False)


def latest_match(folder: Path, pattern: str) -> Optional[Path]:
    hits = [Path(p) for p in glob.glob(str(folder / pattern)) if not os.path.basename(p).startswith("~$")]
    if not hits:
        return None
    hits.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    return hits[0]


def build_normalizer(canon_names: List[str], master: Dict[str, Any], map_csv: Path):
    canon_set = set(canon_names)
    alias_map: Dict[str, str] = {}

    for k, v in (master.get("aliases") or {}).items():
        alias_map[clean_str(k)] = clean_str(v)

    if map_csv.exists():
        df = read_csv_df(map_csv)
        if "平台门店名" in df.columns and "标准店名" in df.columns:
            for _, row in df.iterrows():
                raw = clean_str(row["平台门店名"])
                std = clean_str(row["标准店名"])
                if raw and std:
                    alias_map[raw] = std
                    alias_map[raw.replace("（", "(").replace("）", ")")] = std
                    alias_map[raw.replace("(", "（").replace(")", "）")] = std

    # Explicit known cross-system aliases (follow canonical names from latest.json!)
    extra = {
        "鲜东北饺子馆（常州邹区店）": "常州邹区",
        "鲜东北饺子馆(常州邹区店)": "常州邹区",
        "常州邹区": "常州邹区",
        "安徽芜湖": "-安徽芜湖",
        "鲜东北饺子馆(安徽芜湖店)": "-安徽芜湖",
        "鲜东北饺子馆（安徽芜湖店）": "-安徽芜湖",
        "平江万达": "苏州平江万达",
        "鲜东北饺子馆(平江万达店)": "苏州平江万达",
        "鲜东北饺子馆（平江万达店）": "苏州平江万达",
        "静安": "馆 静安",
        "鲜东北饺子馆（静安店）": "馆 静安",
        "鲜东北饺子馆(静安店)": "馆 静安",
        "馆 静安": "馆 静安",
        "红星大都汇": "红星大都会",
        "红星大都汇店": "红星大都会",
        "鲜东北饺子馆(红星大都汇店)": "红星大都会",
        "鲜东北饺子馆（红星大都会店）": "红星大都会",
        "鲜东北饺子馆（油坊桥店）": "南京油坊桥",
        "鲜东北饺子馆(油坊店)": "南京油坊桥",
        "鲜东北饺子馆（油坊店）": "南京油坊桥",
        "鲜东北饺子馆（栖霞区店）": "南京栖霞",
        "鲜东北饺子馆(栖霞区店)": "南京栖霞",
        "鲜东北饺子馆（栖霞店）": "南京栖霞",
        "鲜东北饺子馆（九里亭涞坊路店）": "上海九亭",
        "鲜东北饺子馆(上海九里亭店)": "上海九亭",
        "鲜东北饺子馆（巴城景丰路店）": "昆山巴城",
        "鲜东北饺子馆(昆山巴城店)": "昆山巴城",
        "鲜东北饺子馆（吴江店）": "吴江店第二平台",
        "鲜东北饺子馆(吴江店)": "吴江店第二平台",
        "鲜东北饺子馆（吴中店）": "吴中月浜街",
        "鲜东北饺子馆(吴中店)": "吴中月浜街",
        "鲜东北饺子馆（武进东方路店）": "常州武进东方路",
        "鲜东北饺子馆（常州武进东方路店）": "常州武进东方路",
        "鲜东北饺子馆（临沂东鲁商业广场）": "鲁商中心",
        "鲜东北饺子馆(上海松江环城店)": "松江环城路",
        "鲜东北饺子馆（松江环城路店）": "松江环城路",
        "鲜东北饺子馆(松江环城路店)": "松江环城路",
        "震美路": "无锡滨湖",
        "震美路店": "无锡滨湖",
        "鲜东北饺子馆(震美路店)": "无锡滨湖",
        "鲜东北饺子馆（震美路店）": "无锡滨湖",
        "滨湖": "无锡滨湖",
        "滨湖店": "无锡滨湖",
        "鲜东北饺子馆(滨湖店)": "无锡滨湖",
        "鲜东北饺子馆（滨湖店）": "无锡滨湖",
        "长兴路": "馆 静安",
        "长兴路店": "馆 静安",
        "鲜东北饺子馆(长兴路店)": "馆 静安",
        "鲜东北饺子馆（长兴路店）": "馆 静安",
        "红油馄饨·烧粉·贵阳花溪": "贵阳花溪",
        "红油馄饨·烧粉·贵阳花溪店": "贵阳花溪",
        "鲜东北饺子馆(红油馄饨·烧粉·贵阳花溪店)": "贵阳花溪",
        "鲜东北饺子馆（红油馄饨·烧粉·贵阳花溪店）": "贵阳花溪",
    }
    alias_map.update(extra)

    def normalize(raw_name: Any) -> Tuple[str, bool]:
        nm = clean_str(raw_name)
        if not nm:
            return "", False
        nm_half = nm.replace("（", "(").replace("）", ")")
        for cand in (nm, nm_half):
            if cand in canon_set:
                return cand, True
            if cand in alias_map:
                tgt = alias_map[cand]
                # Follow one hop if target is itself aliased to canon
                if tgt in canon_set:
                    return tgt, True
                if tgt in alias_map and alias_map[tgt] in canon_set:
                    return alias_map[tgt], True
                return tgt, tgt in canon_set
        stripped = re.sub(r"^(?:喆马)?鲜东北饺子馆\s*\((.*?)(?:店)?\)$", r"\1", nm_half).strip()
        if stripped in canon_set:
            return stripped, True
        if stripped in alias_map:
            tgt = alias_map[stripped]
            return tgt, tgt in canon_set
        # Unique substring hit against canon names
        if len(stripped) >= 2:
            hits = [c for c in canon_names if stripped in c or (len(c) >= 3 and c in stripped)]
            if len(hits) == 1:
                return hits[0], True
        return stripped or nm, False

    return normalize


def norm_date_str(v: Any) -> str:
    s = clean_str(v)
    if not s:
        return ""
    m = re.search(r"(\d{4})[-/](\d{1,2})[-/](\d{1,2})", s)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    m = re.search(r"(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)", s)
    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    return s[:10]


def collect_unique_files(folders: List[Path], pattern: str) -> List[Path]:
    hits: List[Path] = []
    for folder in folders:
        if not folder.exists():
            continue
        for p_str in glob.glob(str(folder / pattern)):
            p = Path(p_str)
            if p.is_file() and not p.name.startswith("~$"):
                hits.append(p)
    # Deduplicate Chrome copy suffixes like " (1)" with identical file size
    by_key: Dict[Tuple[str, int], Path] = {}
    for p in sorted(hits, key=lambda x: x.stat().st_mtime):
        canon_stem = re.sub(r"\s*\(\d+\)$", "", p.stem)
        # Also strip _已导入 timestamp prefix for dedup
        canon_stem = re.sub(r"^\d{8}_\d{6}_", "", canon_stem)
        key = (canon_stem + p.suffix.lower(), p.stat().st_size)
        if key not in by_key:
            by_key[key] = p
    return sorted(by_key.values(), key=lambda x: x.stat().st_mtime)


def collect_store_tables(main_dir: Path, dl_dir: Path, normalize):
    sources_used = 0
    search_dirs = [dl_dir, main_dir / "inbox" / "_已导入", main_dir / "inbox"]

    # 1. Meituan 86-col Dec CSVs (dynamic)
    mt_paths = collect_unique_files(search_dirs, "*门店_全部门店_202612*.csv")
    mt_dfs = []
    for p in mt_paths:
        try:
            df = read_csv_df(p)
            if "日期" in df.columns and "门店id" in df.columns:
                df["日期"] = df["日期"].map(norm_date_str)
                df = df[df["日期"].str.startswith("2026-12")]
                if len(df) > 0:
                    mt_dfs.append(df)
                    sources_used += 1
        except Exception:
            continue
    if not mt_dfs:
        raise RuntimeError("未找到任何 2026-12 美团门店日明细 CSV")
    mt = pd.concat(mt_dfs, ignore_index=True).drop_duplicates(subset=["日期", "门店id"], keep="last")
    mt_num_cols = [
        "商品原价", "包装费", "优惠前总额", "顾客实付", "有效订单", "活动补贴",
        "商家活动支出", "平台活动补贴", "平台服务费(含佣金和配送服务费)",
        "公益捐款", "其它支出", "订单收入", "取消订单", "商责取消订单",
        "食品安全负反馈率", "出餐完成上报率/配送准时率", "近30日日均高峰营业时长",
        "综合体验分",
    ]
    mt_num = {}
    for c in mt_num_cols:
        if c in mt.columns:
            mt_num[c] = clean_num_series(mt[c])
    mt = pd.concat([mt[["日期", "门店名称", "门店id"]], pd.DataFrame(mt_num)], axis=1)
    mt["std_name"], mt["in_canon"] = zip(*mt["门店名称"].map(normalize))

    # 2. Taobao 124-col Dec XLSXs (dynamic)
    tb_paths = collect_unique_files(search_dirs, "*门店下载_202612*.xlsx")
    tb_dfs = []
    for p in tb_paths:
        try:
            df = pd.read_excel(p, sheet_name="data")
            if "日期" in df.columns and "门店编号" in df.columns:
                df["日期"] = df["日期"].map(norm_date_str)
                df = df[df["日期"].str.startswith("2026-12")]
                if len(df) > 0:
                    tb_dfs.append(df)
                    sources_used += 1
        except Exception:
            continue
    if not tb_dfs:
        raise RuntimeError("未找到任何 2026-12 淘宝门店日明细 XLSX")
    tb = pd.concat(tb_dfs, ignore_index=True).drop_duplicates(subset=["日期", "门店编号"], keep="last")
    tb_num_cols = [
        "有效订单", "无效订单", "商户原因无效订单数", "收入", "营业额", "商品销售额", "打包费",
        "支出", "平台技术服务费", "履约技术服务费", "智能满减服务费", "退单费用", "其他支出",
        "顾客实付总额", "活动总补贴", "饿了么补贴", "代理商补贴",
        "商家活动成本（含满减活动）", "异常关店时长", "差评订单数", "投诉订单数",
        "出餐超时订单数", "单均出餐时长", "拒单数", "商责退单数", "商责取消数", "库存不足商品数",
    ]
    tb_num = {c: clean_num_series(tb[c]) for c in tb_num_cols if c in tb.columns}
    tb = pd.concat([tb[["日期", "门店名称", "门店编号"]], pd.DataFrame(tb_num)], axis=1)
    tb["std_name"], tb["in_canon"] = zip(*tb["门店名称"].map(normalize))

    # 3. JD 29-col Dec XLSXs (dynamic)
    jd_paths = collect_unique_files(search_dirs, "*门店_202612*_鲜东北_*.xlsx")
    jd_dfs = []
    for p in jd_paths:
        try:
            df = pd.read_excel(p, sheet_name=0)
            if "日期" in df.columns and "门店id" in df.columns:
                df["日期"] = df["日期"].map(norm_date_str)
                df = df[df["日期"].str.startswith("2026-12")]
                if len(df) > 0:
                    jd_dfs.append(df)
                    sources_used += 1
        except Exception:
            continue
    if not jd_dfs:
        raise RuntimeError("未找到任何 2026-12 京东门店日明细 XLSX")
    jd = pd.concat(jd_dfs, ignore_index=True).drop_duplicates(subset=["日期", "门店id"], keep="last")
    jd_num_cols = [
        "收入", "营业额", "支出", "活动补贴", "顾客实付", "有效订单",
        "商家活动成本", "佣金", "配送服务费", "日均营业时长", "日均高峰营业时长",
        "履约准时率", "平均履约时长", "商责介入率", "服务问题发生率",
    ]
    jd_num = {c: clean_num_series(jd[c]) for c in jd_num_cols if c in jd.columns}
    jd = pd.concat([jd[["日期", "门店名称", "门店id"]], pd.DataFrame(jd_num)], axis=1)
    jd["std_name"], jd["in_canon"] = zip(*jd["门店名称"].map(normalize))

    all_dec_dates = sorted(set(mt["日期"].dropna()) | set(tb["日期"].dropna()) | set(jd["日期"].dropna()))
    max_dec_date = all_dec_dates[-1] if all_dec_dates else "2026-12-26"
    dec_days = len(all_dec_dates) if all_dec_dates else 26

    return mt, tb, jd, sources_used, max_dec_date, dec_days


def build_commission_waterfall(mt: pd.DataFrame, tb: pd.DataFrame, jd: pd.DataFrame) -> List[Dict[str, Any]]:
    # Meituan
    mt_gmv = float(mt["优惠前总额"].sum())
    mt_paid = float(mt["顾客实付"].sum())
    mt_net = float(mt["订单收入"].sum())
    mt_pack = float(mt["包装费"].sum())
    mt_mer = float(mt["商家活动支出"].sum())
    mt_plat = float(mt["平台活动补贴"].sum())
    mt_fee = float(mt["平台服务费(含佣金和配送服务费)"].sum())
    mt_ord = int(round(mt["有效订单"].sum()))
    mt_row = {
        "plat": "美团外卖",
        "orders": mt_ord,
        "gmv": r2(mt_gmv),
        "paid": r2(mt_paid),
        "net": r2(mt_net),
        "pack_fee": r2(mt_pack),
        "mer_sub": r2(mt_mer),
        "plat_sub": r2(mt_plat),
        "platform_fee": r2(mt_fee),
        "commission": None,  # 美团门店表合列未拆分
        "delivery_fee": None,
        "net_rate": r4(mt_net / mt_gmv) if mt_gmv > 0 else None,
        "take_rate_paid": r4(mt_fee / mt_paid) if mt_paid > 0 else None,
        "mer_sub_share": r4(mt_mer / (mt_mer + mt_plat)) if (mt_mer + mt_plat) > 0 else None,
        "avg_net_order": r2(mt_net / mt_ord) if mt_ord > 0 else None,
    }

    # Taobao
    tb_gmv = float(tb["营业额"].sum())
    tb_paid = float(tb["顾客实付总额"].sum())
    tb_net = float(tb["收入"].sum())
    tb_pack = float(tb["打包费"].sum())
    tb_mer = float(tb["商家活动成本（含满减活动）"].sum())
    tb_plat = float(tb["饿了么补贴"].sum() + tb["代理商补贴"].sum())
    tb_comm = float(tb["平台技术服务费"].sum())
    tb_deliv = float(tb["履约技术服务费"].sum())
    tb_fee = tb_comm + tb_deliv
    tb_ord = int(round(tb["有效订单"].sum()))
    tb_row = {
        "plat": "淘宝闪购",
        "orders": tb_ord,
        "gmv": r2(tb_gmv),
        "paid": r2(tb_paid),
        "net": r2(tb_net),
        "pack_fee": r2(tb_pack),
        "mer_sub": r2(tb_mer),
        "plat_sub": r2(tb_plat),
        "platform_fee": r2(tb_fee),
        "commission": r2(tb_comm),
        "delivery_fee": r2(tb_deliv),
        "net_rate": r4(tb_net / tb_gmv) if tb_gmv > 0 else None,
        "take_rate_paid": r4(tb_fee / tb_paid) if tb_paid > 0 else None,
        "mer_sub_share": r4(tb_mer / (tb_mer + tb_plat)) if (tb_mer + tb_plat) > 0 else None,
        "avg_net_order": r2(tb_net / tb_ord) if tb_ord > 0 else None,
    }

    # JD
    jd_gmv = float(jd["营业额"].sum())
    jd_paid = float(jd["顾客实付"].sum())
    jd_net = float(jd["收入"].sum())
    jd_mer = float(jd["商家活动成本"].sum())
    jd_tot_sub = float(jd["活动补贴"].sum())
    jd_plat = max(0.0, jd_tot_sub - jd_mer)
    jd_comm = float(jd["佣金"].sum())
    jd_deliv = float(jd["配送服务费"].sum())
    jd_fee = jd_comm + jd_deliv
    jd_ord = int(round(jd["有效订单"].sum()))
    jd_row = {
        "plat": "京东外卖",
        "orders": jd_ord,
        "gmv": r2(jd_gmv),
        "paid": r2(jd_paid),
        "net": r2(jd_net),
        "pack_fee": None,  # 京东 29 列门店表无打包费列
        "mer_sub": r2(jd_mer),
        "plat_sub": r2(jd_plat),
        "platform_fee": r2(jd_fee),
        "commission": r2(jd_comm),
        "delivery_fee": r2(jd_deliv),
        "net_rate": r4(jd_net / jd_gmv) if jd_gmv > 0 else None,
        "take_rate_paid": r4(jd_fee / jd_paid) if jd_paid > 0 else None,
        "mer_sub_share": r4(jd_mer / (jd_mer + jd_plat)) if (jd_mer + jd_plat) > 0 else None,
        "avg_net_order": r2(jd_net / jd_ord) if jd_ord > 0 else None,
    }
    return [mt_row, tb_row, jd_row]


def build_hidden_fees(main_dir: Path, dl_dir: Path, normalize, stores_count: int, dec_days: int = 26) -> Tuple[Dict[str, Any], Dict[str, float], int]:
    sources_used = 0
    agency_by_store: Dict[str, float] = defaultdict(float)

    # 1. Meituan Settlement Summary (dynamic latest with 汇总信息 sheet)
    mt_items: Dict[str, Tuple[int, float]] = {}
    mt_period = "2026-12-01 ~ 2026-12-26"
    mt_cands = [Path(p) for p in glob.glob(str(dl_dir / "全部门店2026-12-01~2026-12-*订单*.xlsx")) if not os.path.basename(p).startswith("~$")]
    def _mt_settle_key(fp: Path):
        m = re.search(r"~(\d{4}-\d{2}-\d{2})", fp.name)
        return (m.group(1) if m else "0000-00-00", fp.stat().st_mtime)
    mt_cands.sort(key=_mt_settle_key, reverse=True)
    mt_settle_path = None
    for cand in mt_cands:
        try:
            wb_chk = openpyxl.load_workbook(cand, read_only=True, data_only=True)
            has_sum = "汇总信息" in wb_chk.sheetnames
            wb_chk.close()
            if has_sum:
                mt_settle_path = cand
                break
        except Exception:
            continue
    if mt_settle_path and mt_settle_path.exists():
        sources_used += 1
        wb = openpyxl.load_workbook(mt_settle_path, read_only=True, data_only=True)
        if "汇总信息" in wb.sheetnames:
            ws = wb["汇总信息"]
            ws.reset_dimensions()
            for row in ws.iter_rows(values_only=True):
                vals = [x for x in row if x is not None and clean_str(x) != ""]
                if len(vals) >= 2 and clean_str(vals[0]) == "账单日期":
                    mt_period = clean_str(vals[1])
                if len(vals) >= 3 and str(vals[1]).endswith("笔"):
                    mt_items[clean_str(vals[0])] = (parse_cnt(vals[1]), parse_rmb(vals[2]))
        wb.close()

    def mt_net_cost(pos_key: str, refund_key: Optional[str] = None) -> float:
        amt = mt_items.get(pos_key, (0, 0.0))[1]
        if refund_key:
            amt += mt_items.get(refund_key, (0, 0.0))[1]
        return max(0.0, -amt)

    mt_ins = (
        mt_net_cost("食品安全理赔-投保扣款", "食品安全理赔-投保退款")
        + mt_net_cost("准时保-投保扣款", "准时保-投保退款")
        + mt_net_cost("用户取消险-投保扣款")
    )
    mt_promo = (
        mt_net_cost("拼好饭推广服务费", "拼好饭推广服务费_退款")
        + mt_net_cost("赏金联盟服务费", "赏金联盟服务费退款")
        + mt_net_cost("订单通", "订单通退款")
        + mt_net_cost("拼单宝费用", "拼单宝费用退款")
        + mt_net_cost("津贴联盟", "津贴联盟退款")
        + mt_net_cost("站外推广费", "站外推广费-退款")
        + mt_net_cost("随单返推广费转入广告", "随单返推广费转入广告退款")
        + mt_net_cost("流量助手节省转入广告")
    )
    mt_pen = (
        mt_net_cost("赔付扣款")
        + mt_net_cost("补送配送费")
        + mt_net_cost("商责取消配送服务费")
        + mt_net_cost("配送小费")
        + mt_net_cost("补送小费")
        + mt_net_cost("配送费用")
        + mt_net_cost("配送订单取消扣款")
    )
    mt_top = [
        {"name": "食品安全理赔投保(净)", "cnt": mt_items.get("食品安全理赔-投保扣款", (0, 0))[0], "amt": r2(mt_net_cost("食品安全理赔-投保扣款", "食品安全理赔-投保退款"))},
        {"name": "拼好饭推广服务费(净)", "cnt": mt_items.get("拼好饭推广服务费", (0, 0))[0], "amt": r2(mt_net_cost("拼好饭推广服务费", "拼好饭推广服务费_退款"))},
        {"name": "赏金联盟服务费(净)", "cnt": mt_items.get("赏金联盟服务费", (0, 0))[0], "amt": r2(mt_net_cost("赏金联盟服务费", "赏金联盟服务费退款"))},
        {"name": "订单通(净)", "cnt": mt_items.get("订单通", (0, 0))[0], "amt": r2(mt_net_cost("订单通", "订单通退款"))},
        {"name": "拼单宝费用(净)", "cnt": mt_items.get("拼单宝费用", (0, 0))[0], "amt": r2(mt_net_cost("拼单宝费用", "拼单宝费用退款"))},
        {"name": "津贴联盟(净)", "cnt": mt_items.get("津贴联盟", (0, 0))[0], "amt": r2(mt_net_cost("津贴联盟", "津贴联盟退款"))},
        {"name": "站外推广费(净)", "cnt": mt_items.get("站外推广费", (0, 0))[0], "amt": r2(mt_net_cost("站外推广费", "站外推广费-退款"))},
        {"name": "准时保投保(净)", "cnt": mt_items.get("准时保-投保扣款", (0, 0))[0], "amt": r2(mt_net_cost("准时保-投保扣款", "准时保-投保退款"))},
        {"name": "用户取消险", "cnt": mt_items.get("用户取消险-投保扣款", (0, 0))[0], "amt": r2(mt_net_cost("用户取消险-投保扣款"))},
        {"name": "补送/商责取消/赔付", "cnt": mt_items.get("补送配送费", (0, 0))[0] + mt_items.get("商责取消配送服务费", (0, 0))[0] + mt_items.get("赔付扣款", (0, 0))[0], "amt": r2(mt_net_cost("补送配送费") + mt_net_cost("商责取消配送服务费") + mt_net_cost("赔付扣款"))},
    ]

    # 2. Taobao Bill (dynamic latest Dec bill)
    tb_summary: Dict[str, Tuple[int, float]] = {}
    tb_period = "2026-12-01 ~ 2026-12-26"
    agency_alert = None
    tb_cands = [Path(p) for p in glob.glob(str(dl_dir / "*-鲜东北20262026.12.01-2026.12.*账单*.xlsx")) if not os.path.basename(p).startswith("~$")]
    def _tb_bill_key(fp: Path):
        m = re.search(r"-(2026\.12\.\d{2})账单", fp.name)
        return (m.group(1) if m else "0000.00.00", fp.stat().st_mtime)
    tb_cands.sort(key=_tb_bill_key, reverse=True)
    tb_bill_path = tb_cands[0] if tb_cands else None
    if tb_bill_path and tb_bill_path.exists():
        sources_used += 1
        wb = openpyxl.load_workbook(tb_bill_path, read_only=True, data_only=True)
        if "汇总信息" in wb.sheetnames:
            ws = wb["汇总信息"]
            ws.reset_dimensions()
            for row in ws.iter_rows(values_only=True):
                vals = [x for x in row if x is not None and clean_str(x) != ""]
                if len(vals) >= 2 and clean_str(vals[0]) == "账单日期":
                    tb_period = clean_str(vals[1])
                elif len(vals) >= 3:
                    tb_summary[clean_str(vals[0])] = (parse_cnt(vals[2]), parse_rmb(vals[1]))
        if "代运营佣金明细" in wb.sheetnames:
            ws = wb["代运营佣金明细"]
            ws.reset_dimensions()
            rows = list(ws.iter_rows(values_only=True))
            if len(rows) > 1:
                hdr = [clean_str(x) for x in rows[0]]
                ci_st = hdr.index("门店名称") if "门店名称" in hdr else -1
                ci_amt = hdr.index("结算金额") if "结算金额" in hdr else -1
                ci_rate = hdr.index("代运营服务费率") if "代运营服务费率" in hdr else -1
                cnt_by_st: Dict[str, int] = defaultdict(int)
                rate_val = None
                for rr in rows[1:]:
                    if ci_st < 0 or ci_amt < 0 or not rr[ci_st]:
                        continue
                    sn, _ = normalize(rr[ci_st])
                    amt = abs(parse_rmb(rr[ci_amt]))
                    agency_by_store[sn] += amt
                    cnt_by_st[sn] += 1
                    if rate_val is None and ci_rate >= 0 and rr[ci_rate]:
                        rate_val = parse_rmb(clean_str(rr[ci_rate]).replace("%", ""))
                if agency_by_store:
                    top_st, top_amt = max(agency_by_store.items(), key=lambda x: x[1])
                    agency_alert = {
                        "store": top_st,
                        "plat": "淘宝闪购",
                        "rate_pct": r2(rate_val) if rate_val is not None else 8.0,
                        "orders": cnt_by_st[top_st],
                        "amt": r2(top_amt),
                    }
        wb.close()

    tb_ins = max(0.0, -tb_summary.get("保障服务费用", (0, 0.0))[1])
    tb_promo = max(0.0, -tb_summary.get("推广佣金", (0, 0.0))[1])
    tb_agency = max(0.0, -tb_summary.get("代运营佣金", (0, 0.0))[1])
    tb_resend = max(0.0, -tb_summary.get("补发菜品配送费", (0, 0.0))[1])
    tb_comp = max(0.0, -tb_summary.get("赔付扣款", (0, 0.0))[1])
    tb_pen = tb_agency + tb_resend + tb_comp
    tb_top = [
        {"name": "保障服务费(安心吃)", "cnt": tb_summary.get("保障服务费用", (0, 0))[0], "amt": r2(tb_ins)},
        {"name": "闪购联盟推广佣金", "cnt": tb_summary.get("推广佣金", (0, 0))[0], "amt": r2(tb_promo)},
        {"name": "补发菜品配送费", "cnt": tb_summary.get("补发菜品配送费", (0, 0))[0], "amt": r2(tb_resend)},
        {"name": "代运营佣金(贵阳花溪)", "cnt": tb_summary.get("代运营佣金", (0, 0))[0], "amt": r2(tb_agency)},
        {"name": "赔付扣款", "cnt": tb_summary.get("赔付扣款", (0, 0))[0], "amt": r2(tb_comp)},
    ]

    # 3. JD Settlement Cache (保险单: 食安险 / 准时保+) — 动态读取最新 202612XX 账期全部分片
    jd_ins_items = []
    jd_ins = 0.0
    jd_period = "2026-12-01 ~ 2026-12-25"
    jd_cands = sorted(glob.glob(str(main_dir / r"data\_jd_settle_cache_91521970_对账单下载_202612*_全部_*.csv")))
    if jd_cands:
        # 挑最新账期日（YYYYMMDD）与对应任务号的全部分片
        def _jd_key(fp_s: str):
            bn = os.path.basename(fp_s)
            m = re.search(r"_(\d{8})_全部_(\d+)", bn)
            return (m.group(1), int(m.group(2))) if m else ("00000000", 0)
        best_dt, best_tid = max(_jd_key(p) for p in jd_cands)
        jd_files = [Path(p) for p in jd_cands if _jd_key(p) == (best_dt, best_tid)]
        jd_period = f"2026-12-01 ~ {best_dt[:4]}-{best_dt[4:6]}-{best_dt[6:8]}"
        jd_dfs = []
        for jf in jd_files:
            sources_used += 1
            jd_dfs.append(pd.read_csv(jf, usecols=["订单类型", "订单二级类型", "应结金额"], low_memory=False))
        jd_sc = pd.concat(jd_dfs, ignore_index=True)
        jd_sc["amt"] = pd.to_numeric(jd_sc["应结金额"], errors="coerce")
        ins_df = jd_sc[jd_sc["订单类型"] == "保险单"]
        for sub_type, grp in ins_df.groupby("订单二级类型"):
            amt = max(0.0, -float(grp["amt"].sum()))
            jd_ins += amt
            jd_ins_items.append({"name": f"京东{sub_type}", "cnt": int(len(grp)), "amt": r2(amt)})
        jd_ins_items.sort(key=lambda x: x["amt"] or 0, reverse=True)

    ins_total = mt_ins + tb_ins + jd_ins
    promo_total = mt_promo + tb_promo
    pen_total = mt_pen + tb_pen
    grand = ins_total + promo_total + pen_total
    monthly_est = grand / float(max(1, dec_days)) * 30.0
    active_n = max(1, stores_count - 4)  # approx active stores (~48)

    result = {
        "grand_total": r2(grand),
        "monthly_est": r2(monthly_est),
        "per_store_month_est": r2(monthly_est / active_n),
        "insurance_total": r2(ins_total),
        "bill_promo_total": r2(promo_total),
        "penalty_total": r2(pen_total),
        "by_plat": [
            {
                "plat": "美团外卖", "period": mt_period,
                "insurance": r2(mt_ins), "bill_promo": r2(mt_promo), "penalties": r2(mt_pen),
                "total": r2(mt_ins + mt_promo + mt_pen), "top_items": mt_top,
            },
            {
                "plat": "淘宝闪购", "period": tb_period,
                "insurance": r2(tb_ins), "bill_promo": r2(tb_promo), "penalties": r2(tb_pen),
                "total": r2(tb_ins + tb_promo + tb_pen), "top_items": tb_top,
            },
            {
                "plat": "京东外卖", "period": jd_period,
                "insurance": r2(jd_ins), "bill_promo": None, "penalties": None,
                "total": r2(jd_ins), "top_items": jd_ins_items,
            },
        ],
        "agency_alert": agency_alert,
    }
    return result, dict(agency_by_store), sources_used


def build_promo_deep(main_dir: Path, dl_dir: Path, jd_df: pd.DataFrame, normalize):
    sources_used = 0
    jzt_months = []
    jzt_store_map: Dict[str, Dict[str, Any]] = {}
    jzt_dec_period = "12/01~12/26"

    def _latest_jzt(pat: str) -> Optional[Path]:
        cands = []
        for folder in (main_dir / "data" / "京东推广分日", dl_dir):
            if folder.exists():
                for p_s in glob.glob(str(folder / pat)):
                    p = Path(p_s)
                    if p.is_file() and not p.name.startswith("~$"):
                        cands.append(p)
        if not cands:
            return None
        def _k(fp: Path):
            ms = re.findall(r"(\d{8})", fp.name)
            return (ms[-1] if ms else "00000000", fp.stat().st_mtime)
        cands.sort(key=_k, reverse=True)
        return cands[0]

    jzt_nov_fp = _latest_jzt("鲜东北_门店报表_按门店查看_20261101_202611*.csv")
    jzt_dec_fp = _latest_jzt("鲜东北_门店报表_按门店查看_20261201_202612*.csv")
    if jzt_dec_fp:
        ms = re.findall(r"(\d{8})", jzt_dec_fp.name)
        if len(ms) >= 2:
            a, b = ms[-2], ms[-1]
            jzt_dec_period = f"{a[4:6]}/{a[6:8]}~{b[4:6]}/{b[6:8]}"

    for month, fp in [
        ("2026-11", jzt_nov_fp),
        ("2026-12", jzt_dec_fp),
    ]:
        if not fp or not fp.exists():
            continue
        sources_used += 1
        df = read_csv_df(fp)
        for c in ["推广花费（元）", "推广曝光量（次）", "推广进店量(次)"]:
            if c in df.columns:
                df[c] = clean_num_series(df[c]).fillna(0.0)
        sp = float(df["推广花费（元）"].sum())
        imp = float(df["推广曝光量（次）"].sum())
        clk = float(df["推广进店量(次)"].sum())
        jzt_months.append({
            "month": month,
            "stores": int(df["秒送门店id"].nunique()),
            "spend": r2(sp),
            "imp": int(round(imp)),
            "clk": int(round(clk)),
            "cpm": r2(sp / imp * 1000) if imp > 0 else None,
            "cpc": r2(sp / clk) if clk > 0 else None,
            "ctr": r4(clk / imp) if imp > 0 else None,
        })
        if month == "2026-12":
            df["std_name"], _ = zip(*df["门店名称"].map(normalize))
            jd_net_by_st = jd_df.groupby("std_name")["收入"].sum().to_dict()
            for sn, g in df.groupby("std_name"):
                s_sp = float(g["推广花费（元）"].sum())
                s_imp = float(g["推广曝光量（次）"].sum())
                s_clk = float(g["推广进店量(次)"].sum())
                s_net = float(jd_net_by_st.get(sn, 0.0))
                jzt_store_map[sn] = {
                    "name": sn,
                    "spend": r2(s_sp),
                    "imp": int(round(s_imp)),
                    "clk": int(round(s_clk)),
                    "cpm": r2(s_sp / s_imp * 1000) if s_imp > 0 else None,
                    "cpc": r2(s_sp / s_clk) if s_clk > 0 else None,
                    "ctr": r4(s_clk / s_imp) if s_imp > 0 else None,
                    "jd_net": r2(s_net) if s_net > 0 else None,
                    "ratio": r4(s_sp / s_net) if s_net > 0 else None,
                }

    jzt_stores = sorted(jzt_store_map.values(), key=lambda x: x["spend"] or 0, reverse=True)

    # Taobao promo balance (sheet: 汇总数据, latest date per 分店ID)
    tb_bal_by_store: Dict[str, Dict[str, Any]] = {}
    tb_balance = {"total_stores": 0, "total_balance": 0.0, "zero_count": 0, "low_runway_count": 0, "alerts": []}
    tb_p = latest_match(dl_dir, "分店消费记录_90719599_*.xlsx")
    if tb_p and tb_p.exists():
        sources_used += 1
        df = pd.read_excel(tb_p, sheet_name="汇总数据")
        for c in ["推广消费（元）", "余额（元）", "现金余额（元）", "红包余额（元）"]:
            if c in df.columns:
                df[c] = clean_num_series(df[c]).fillna(0.0)
        df["分店ID"] = df["分店ID"].astype(str).str.strip()
        df["std_name"], _ = zip(*df["分店名称"].map(normalize))
        df = df.sort_values(["分店ID", "日期"])
        latest_df = df.groupby("分店ID").tail(1)[["分店ID", "std_name", "日期", "余额（元）"]]
        spend_df = df.groupby("分店ID").agg(dec_spend=("推广消费（元）", "sum"), active_days=("日期", "nunique")).reset_index()
        m = latest_df.merge(spend_df, on="分店ID")
        tb_dec_days = float(max(1, int(df["日期"].nunique())))
        m["daily_spend"] = m["dec_spend"] / tb_dec_days
        alerts = []
        zero_cnt = 0
        for _, row in m.iterrows():
            bal = float(row["余额（元）"])
            sp = float(row["dec_spend"])
            daily = float(row["daily_spend"])
            runway = (bal / daily) if daily > 0 else None
            sn = row["std_name"]
            tb_bal_by_store[sn] = {"balance": r2(bal), "dec_spend": r2(sp), "runway_days": r2(runway)}
            if sp >= 500:
                if bal <= 0.01:
                    zero_cnt += 1
                if runway is not None and runway < 5.0:
                    alerts.append({
                        "name": sn,
                        "dec_spend": r2(sp),
                        "balance": r2(bal),
                        "daily_spend": r2(daily),
                        "runway_days": r2(runway),
                    })
        alerts.sort(key=lambda x: x["runway_days"] if x["runway_days"] is not None else 999)
        tb_balance = {
            "total_stores": int(len(m)),
            "total_balance": r2(float(m["余额（元）"].sum())),
            "zero_count": zero_cnt,
            "low_runway_count": len(alerts),
            "alerts": alerts,
        }

    # Cross-platform Ad Tools comparison
    ad_tools = []
    p_zdb = dl_dir / "1103109-门店维度明细数据20261226-20261226.xlsx"
    if p_zdb.exists():
        sources_used += 1
        d = pd.read_excel(p_zdb)
        sp = float(clean_num_series(d["推广消费实付(元)"]).sum())
        imp = float(clean_num_series(d["整体曝光数(次)"]).sum())
        clk = float(clean_num_series(d["整体访问数(次)"]).sum())
        ord_v = float(clean_num_series(d["整体订单数(单)"]).sum())
        gmv = float(clean_num_series(d["整体订单交易额(元)"]).sum())
        ad_tools.append({
            "plat": "美团外卖", "tool": "涨单宝", "period": "12/26单日",
            "spend": r2(sp), "imp": int(round(imp)), "clk": int(round(clk)),
            "cpm": r2(sp / imp * 1000) if imp else None, "cpc": r2(sp / clk) if clk else None,
            "ctr": r4(clk / imp) if imp else None, "ord": int(round(ord_v)),
            "gmv": r2(gmv), "roi": r2(gmv / sp) if sp else None,
        })
    p_dj = dl_dir / "1103108-门店维度明细数据20261226-20261226.xlsx"
    if p_dj.exists():
        sources_used += 1
        d = pd.read_excel(p_dj)
        d = d[d["推广产品"] == "点金推广"]
        sp = float(clean_num_series(d["推广消费实付(元)"]).sum())
        imp = float(clean_num_series(d["曝光提升数(次)"]).sum())
        clk = float(clean_num_series(d["访问提升数(次)"]).sum())
        ad_tools.append({
            "plat": "美团外卖", "tool": "点金推广", "period": "12/26单日",
            "spend": r2(sp), "imp": int(round(imp)), "clk": int(round(clk)),
            "cpm": r2(sp / imp * 1000) if imp else None, "cpc": r2(sp / clk) if clk else None,
            "ctr": r4(clk / imp) if imp else None, "ord": None, "gmv": None, "roi": None,
        })
    p_scene = dl_dir / "1103117-场景数据按门店查看分析数据20261220-20261226.xlsx"
    if p_scene.exists():
        sources_used += 1
        d = pd.read_excel(p_scene)
        sp = float(clean_num_series(d["推广消费（元）"]).sum())
        ord_v = float(clean_num_series(d["订单量"]).sum())
        gmv = float(clean_num_series(d["实付交易额"]).sum())
        ad_tools.append({
            "plat": "美团外卖", "tool": "稳定转化场景", "period": "12/20~12/26",
            "spend": r2(sp), "imp": None, "clk": None, "cpm": None, "cpc": None,
            "ctr": None, "ord": int(round(ord_v)), "gmv": r2(gmv), "roi": r2(gmv / sp) if sp else None,
        })
    p_tb_dj = dl_dir / "8649915301990719599用户维度分日期2026-12-27 19_42_38.csv"
    if p_tb_dj.exists():
        sources_used += 1
        d = read_csv_df(p_tb_dj)
        for c in ["推广消费(元)", "曝光提升数", "进店提升数", "ROI"]:
            d[c] = clean_num_series(d[c]).fillna(0.0)
        for label, mask in [
            ("斗金推广", d["推广产品"].str.contains("斗金", na=False)),
            ("推广魔方-连锁版", d["推广产品"].str.contains("连锁版", na=False)),
            ("推广魔方-单店版", d["推广产品"].str.contains("单店版", na=False)),
        ]:
            sub = d[mask]
            sp = float(sub["推广消费(元)"].sum())
            if sp <= 0:
                continue
            imp = float(sub["曝光提升数"].sum())
            clk = float(sub["进店提升数"].sum())
            w_roi = float((sub["推广消费(元)"] * sub["ROI"]).sum() / sp) if sp > 0 else None
            ad_tools.append({
                "plat": "淘宝闪购", "tool": label, "period": "12/20~12/26",
                "spend": r2(sp), "imp": int(round(imp)), "clk": int(round(clk)),
                "cpm": r2(sp / imp * 1000) if imp else None, "cpc": r2(sp / clk) if clk else None,
                "ctr": r4(clk / imp) if imp else None, "ord": None, "gmv": None, "roi": r2(w_roi),
            })
    if jzt_months:
        dec_j = jzt_months[-1]
        ad_tools.append({
            "plat": "京东外卖", "tool": "京准通-秒送", "period": jzt_dec_period,
            "spend": dec_j["spend"], "imp": dec_j["imp"], "clk": dec_j["clk"],
            "cpm": dec_j["cpm"], "cpc": dec_j["cpc"], "ctr": dec_j["ctr"],
            "ord": None, "gmv": None, "roi": None,
        })

    return {
        "jzt_months": jzt_months,
        "jzt_stores": jzt_stores,
        "tb_balance": tb_balance,
        "ad_tools": ad_tools,
    }, jzt_store_map, tb_bal_by_store, sources_used


def build_ops_health(
    mt: pd.DataFrame,
    tb: pd.DataFrame,
    jd: pd.DataFrame,
    jzt_map: Dict[str, Dict[str, Any]],
    tb_bal_map: Dict[str, Dict[str, Any]],
    agency_by_store: Dict[str, float],
    canon_names: List[str],
):
    mt_last_date = mt["日期"].max()
    mt_last = mt[mt["日期"] == mt_last_date]

    mt_g = mt.groupby("std_name").agg(
        mt_ord=("有效订单", "sum"),
        mt_cancel=("取消订单", "sum"),
        mt_mer_cancel=("商责取消订单", "sum"),
    )
    mt_last_g = mt_last.groupby("std_name").agg(
        mt_fs_rate=("食品安全负反馈率", "mean"),
        mt_ontime_rate=("出餐完成上报率/配送准时率", "mean"),
        mt_peak_h=("近30日日均高峰营业时长", "mean"),
    )

    tb_g = tb.groupby("std_name").agg(
        tb_ord=("有效订单", "sum"),
        tb_rev=("收入", "sum"),
        tb_close_min=("异常关店时长", "sum"),
        tb_timeout=("出餐超时订单数", "sum"),
        tb_cook_min=("单均出餐时长", "mean"),
        tb_mer_refund=("商责退单数", "sum"),
        tb_mer_cancel=("商责取消数", "sum"),
        tb_bad_ord=("差评订单数", "sum"),
        tb_stockout=("库存不足商品数", "sum"),
    )

    jd_g = jd.groupby("std_name").agg(
        jd_ord=("有效订单", "sum"),
        jd_ontime=("履约准时率", "mean"),
        jd_fulfill_min=("平均履约时长", "mean"),
        jd_inter_rate=("商责介入率", "mean"),
        jd_svc_err=("服务问题发生率", "mean"),
        jd_open_h=("日均营业时长", "mean"),
    )

    all_names = sorted(set(canon_names) | set(mt_g.index) | set(tb_g.index) | set(jd_g.index))
    by_store: Dict[str, Dict[str, Any]] = {}
    for sn in all_names:
        if not sn:
            continue
        in_mt = sn in mt_g.index
        in_ml = sn in mt_last_g.index
        in_tb = sn in tb_g.index
        in_jd = sn in jd_g.index
        jzt = jzt_map.get(sn)
        tbb = tb_bal_map.get(sn)
        tb_ord_v = to_int(tb_g.loc[sn, "tb_ord"]) if in_tb else None
        tb_to_v = to_int(tb_g.loc[sn, "tb_timeout"]) if in_tb else None
        tb_to_rate = r4(tb_to_v / tb_ord_v) if (tb_to_v is not None and tb_ord_v and tb_ord_v > 0) else None

        by_store[sn] = {
            "mt_ord": to_int(mt_g.loc[sn, "mt_ord"]) if in_mt else None,
            "mt_cancel": to_int(mt_g.loc[sn, "mt_cancel"]) if in_mt else None,
            "mt_mer_cancel": to_int(mt_g.loc[sn, "mt_mer_cancel"]) if in_mt else None,
            "mt_fs_rate": r2(mt_last_g.loc[sn, "mt_fs_rate"]) if in_ml else None,
            "mt_ontime_rate": r2(mt_last_g.loc[sn, "mt_ontime_rate"]) if in_ml else None,
            "mt_peak_h": r2(mt_last_g.loc[sn, "mt_peak_h"]) if in_ml else None,
            "tb_ord": tb_ord_v,
            "tb_rev": r2(tb_g.loc[sn, "tb_rev"]) if in_tb else None,
            "tb_close_min": to_int(tb_g.loc[sn, "tb_close_min"]) if in_tb else None,
            "tb_timeout": tb_to_v,
            "tb_timeout_rate": tb_to_rate,
            "tb_cook_min": r2(tb_g.loc[sn, "tb_cook_min"]) if in_tb else None,
            "tb_mer_refund": to_int(tb_g.loc[sn, "tb_mer_refund"]) if in_tb else None,
            "tb_mer_cancel": to_int(tb_g.loc[sn, "tb_mer_cancel"]) if in_tb else None,
            "tb_bad_ord": to_int(tb_g.loc[sn, "tb_bad_ord"]) if in_tb else None,
            "tb_stockout": to_int(tb_g.loc[sn, "tb_stockout"]) if in_tb else None,
            "tb_agency_fee": r2(agency_by_store[sn]) if sn in agency_by_store else None,
            "tb_ad_bal": tbb["balance"] if tbb else None,
            "tb_ad_runway": tbb["runway_days"] if tbb else None,
            "jd_ord": to_int(jd_g.loc[sn, "jd_ord"]) if in_jd else None,
            "jd_ontime": r2(jd_g.loc[sn, "jd_ontime"]) if in_jd else None,
            "jd_fulfill_min": r2(jd_g.loc[sn, "jd_fulfill_min"]) if in_jd else None,
            "jd_inter_rate": r2(jd_g.loc[sn, "jd_inter_rate"]) if in_jd else None,
            "jd_svc_err": r2(jd_g.loc[sn, "jd_svc_err"]) if in_jd else None,
            "jd_open_h": r2(jd_g.loc[sn, "jd_open_h"]) if in_jd else None,
            "jzt_spend": jzt["spend"] if jzt else None,
            "jzt_cpc": jzt["cpc"] if jzt else None,
            "jzt_cpm": jzt["cpm"] if jzt else None,
            "jzt_ctr": jzt["ctr"] if jzt else None,
        }

    # Only keep canon stores + any notable non-canon active stores in rankings
    canon_set = set(canon_names)
    items = [(k, v) for k, v in by_store.items() if k in canon_set or (v.get("tb_timeout") or 0) >= 50 or (v.get("tb_ord") or 0) >= 300]

    top_timeout = sorted(
        [
            {
                "name": k, "in_canon": k in canon_set,
                "tb_timeout": v["tb_timeout"], "tb_ord": v["tb_ord"],
                "tb_timeout_rate": v["tb_timeout_rate"], "jd_ontime": v["jd_ontime"],
            }
            for k, v in items if (v["tb_timeout"] or 0) > 0
        ],
        key=lambda x: x["tb_timeout"],
        reverse=True,
    )[:10]

    # Active stores with abnormal closures first (exclude 0-order closed stores from bleeding list, mark separately)
    top_close = sorted(
        [
            {
                "name": k, "in_canon": k in canon_set,
                "tb_close_min": v["tb_close_min"], "tb_ord": v["tb_ord"], "tb_rev": v["tb_rev"],
                "closed_zero": (v["tb_ord"] or 0) == 0,
            }
            for k, v in items if (v["tb_close_min"] or 0) > 0
        ],
        key=lambda x: (x["closed_zero"], -x["tb_close_min"]),
    )[:12]

    top_mer_cancel = sorted(
        [
            {
                "name": k, "in_canon": k in canon_set,
                "mt_mer_cancel": v["mt_mer_cancel"] or 0,
                "tb_mer_cancel": v["tb_mer_cancel"] or 0,
                "tb_mer_refund": v["tb_mer_refund"] or 0,
                "total": (v["mt_mer_cancel"] or 0) + (v["tb_mer_cancel"] or 0) + (v["tb_mer_refund"] or 0),
            }
            for k, v in items
            if ((v["mt_mer_cancel"] or 0) + (v["tb_mer_cancel"] or 0) + (v["tb_mer_refund"] or 0)) > 0
        ],
        key=lambda x: x["total"],
        reverse=True,
    )[:10]

    top_jd_risk = sorted(
        [
            {
                "name": k, "in_canon": k in canon_set,
                "jd_ord": v["jd_ord"], "jd_ontime": v["jd_ontime"],
                "jd_fulfill_min": v["jd_fulfill_min"], "jd_svc_err": v["jd_svc_err"],
                "jd_inter_rate": v["jd_inter_rate"],
            }
            for k, v in items if (v["jd_ord"] or 0) >= 100 and (v["jd_svc_err"] or 0) > 0
        ],
        key=lambda x: (x["jd_svc_err"] or 0),
        reverse=True,
    )[:10]

    summary = {
        "mt_cancel": int(round(mt["取消订单"].sum())),
        "mt_mer_cancel": int(round(mt["商责取消订单"].sum())),
        "tb_abnormal_close_min": int(round(tb["异常关店时长"].sum())),
        "tb_abnormal_close_h": r2(float(tb["异常关店时长"].sum()) / 60.0),
        "tb_timeout_orders": int(round(tb["出餐超时订单数"].sum())),
        "tb_cook_min_avg": r2(float(tb["单均出餐时长"].mean())),
        "tb_stockout_items": int(round(tb["库存不足商品数"].sum())),
        "tb_bad_orders": int(round(tb["差评订单数"].sum())),
        "tb_mer_refund": int(round(tb["商责退单数"].sum())),
        "tb_mer_cancel": int(round(tb["商责取消数"].sum())),
        "jd_ontime_avg": r2(float(jd["履约准时率"].mean())),
        "jd_fulfill_min_avg": r2(float(jd["平均履约时长"].mean())),
        "jd_svc_err_avg": r2(float(jd["服务问题发生率"].mean())),
    }

    return {
        "summary": summary,
        "by_store": by_store,
        "top_timeout": top_timeout,
        "top_close": top_close,
        "top_mer_cancel": top_mer_cancel,
        "top_jd_risk": top_jd_risk,
    }


def build_cost_gap(main_dir: Path, data: Dict[str, Any]) -> Tuple[Dict[str, Any], int]:
    sources_used = 0
    card_sku_count = 0
    detail_stores_count = 0
    missing_fixed: List[str] = []
    anomalous_fixed: List[Dict[str, Any]] = []
    fixed_truth_count = 0

    wb_path = main_dir / r"data\鲜东北日盈利表+日数据.xlsx"
    if wb_path.exists():
        sources_used += 1
        wb = openpyxl.load_workbook(wb_path, read_only=True, data_only=True)
        if "外卖成本卡" in wb.sheetnames:
            ws_cc = wb["外卖成本卡"]
            ws_cc.reset_dimensions()
            cc_rows = [r for r in ws_cc.iter_rows(values_only=True) if r and r[0]]
            card_sku_count = max(0, len(cc_rows) - 1)
        if "门店详情" in wb.sheetnames:
            ws_md = wb["门店详情"]
            ws_md.reset_dimensions()
            md_rows = list(ws_md.iter_rows(values_only=True))
            if len(md_rows) > 2:
                hdr = [clean_str(x) for x in md_rows[1]]
                i_rent = hdr.index("房租（每日）") if "房租（每日）" in hdr else -1
                i_util = hdr.index("水电（每日）") if "水电（每日）" in hdr else -1
                i_labor = hdr.index("人工（每日）") if "人工（每日）" in hdr else -1
                for rr in md_rows[2:]:
                    if not rr or not (rr[1] or rr[0]):
                        continue
                    detail_stores_count += 1
                    nm = clean_str(rr[1] or rr[0])
                    vals = [rr[i] if 0 <= i < len(rr) else None for i in (i_rent, i_util, i_labor)]
                    nums = [float(v) for v in vals if isinstance(v, (int, float)) and math.isfinite(float(v))]
                    if not nums:
                        missing_fixed.append(nm)
                    elif sum(nums) < 300:
                        anomalous_fixed.append({
                            "name": nm,
                            "rent": r2(vals[0]) if isinstance(vals[0], (int, float)) else None,
                            "util": r2(vals[1]) if isinstance(vals[1], (int, float)) else None,
                            "labor": r2(vals[2]) if isinstance(vals[2], (int, float)) else None,
                            "note": "日固定成本合计 < ¥300，疑似录入错误",
                        })
        wb.close()

    ft_path = main_dir / r"data\固定成本真值_持久.csv"
    if ft_path.exists():
        sources_used += 1
        fixed_truth_count = len(read_csv_df(ft_path))

    unmatched_all = []
    for plat_label, fn in [
        ("美团外卖", "美团订单级_未匹配商品.csv"),
        ("淘宝闪购", "淘宝订单级_未匹配商品.csv"),
        ("京东外卖", "京东订单级_未匹配商品.csv"),
    ]:
        fp = main_dir / "data" / fn
        if fp.exists():
            sources_used += 1
            df = read_csv_df(fp)
            if len(df.columns) >= 2:
                for _, row in df.iterrows():
                    sku = clean_str(row.iloc[0])
                    qty = to_int(parse_rmb(row.iloc[1])) or 0
                    if sku and qty > 0:
                        unmatched_all.append({"plat": plat_label, "sku": sku, "qty": qty})
    unmatched_all.sort(key=lambda x: x["qty"], reverse=True)

    dec_m = next((m for m in (data.get("profit", {}).get("months") or []) if m.get("key") == "2026-12"), None)
    return {
        "card_sku_count": card_sku_count,
        "detail_stores_count": detail_stores_count,
        "missing_fixed_count": len(missing_fixed),
        "missing_fixed_list": missing_fixed[:15],
        "fixed_truth_count": fixed_truth_count,
        "anomalous_fixed": anomalous_fixed,
        "unmatched_order_skus": unmatched_all[:15],
        "dec_uncovered_pct": r4(dec_m.get("uncovered_pct")) if dec_m else None,
        "dec_uncovered_rev": r2(dec_m.get("rev_uncovered")) if dec_m else None,
    }, sources_used


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-json", required=True)
    ap.add_argument("--main-dir", required=True)
    ap.add_argument("--dl-dir", required=True)
    ap.add_argument("--master", required=True)
    ap.add_argument("--out-json", required=True)
    ap.add_argument("--out-html", default="")
    args = ap.parse_args()

    base_path = Path(args.base_json)
    main_dir = Path(args.main_dir)
    dl_dir = Path(args.dl_dir)
    data = json.loads(base_path.read_text(encoding="utf-8"))
    master = json.loads(Path(args.master).read_text(encoding="utf-8"))

    canon_names = [s["name"] for s in data["stores"]]
    normalize = build_normalizer(canon_names, master, main_dir / r"data\门店标准名映射.csv")

    mt, tb, jd, src1, max_dec_date, dec_days = collect_store_tables(main_dir, dl_dir, normalize)
    waterfall = build_commission_waterfall(mt, tb, jd)
    hidden_fees, agency_by_store, src2 = build_hidden_fees(main_dir, dl_dir, normalize, len(canon_names), dec_days)
    promo_deep, jzt_map, tb_bal_map, src3 = build_promo_deep(main_dir, dl_dir, jd, normalize)
    ops_health = build_ops_health(mt, tb, jd, jzt_map, tb_bal_map, agency_by_store, canon_names)
    cost_gap, src4 = build_cost_gap(main_dir, data)

    # Audit store name mapping coverage
    unmapped_active = sorted({
        sn for df, col_ord in [(mt, "有效订单"), (tb, "有效订单"), (jd, "有效订单")]
        for sn, in_c, ord_v in zip(df["std_name"], df["in_canon"], df[col_ord].fillna(0))
        if not in_c and ord_v > 0
    })

    now_str = dt.datetime.now().strftime("%Y-%m-%d %H:%M")
    data["raw_audit"] = {
        "meta": {
            "period": f"2026-12-01 ~ {max_dec_date}",
            "days": dec_days,
            "built_at": now_str,
            "sources_count": src1 + src2 + src3 + src4,
        },
        "hidden_fees": hidden_fees,
        "commission_waterfall": waterfall,
        "promo_deep": promo_deep,
        "ops_health": ops_health,
        "cost_gap": cost_gap,
    }
    data["meta"]["raw_audit_at"] = now_str

    # Strict validation: no NaN / Infinity
    json_text = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    out_json = Path(args.out_json)
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json_text, encoding="utf-8")

    if args.out_html and Path(args.out_html).exists():
        html = Path(args.out_html).read_text(encoding="utf-8")
        marker = re.compile(r"<!--DATA_START-->[\s\S]*?<!--DATA_END-->")
        if not marker.search(html):
            raise RuntimeError("index.html 缺少 <!--DATA_START-->...<!--DATA_END--> 标记")
        safe_embed = json_text.replace("</", "<\\/")
        replacement = f'<!--DATA_START--><script id="xdb-data" type="application/json">{safe_embed}</script><!--DATA_END-->'
        next_html = marker.sub(lambda _m: replacement, html, count=1)
        Path(args.out_html).write_text(next_html, encoding="utf-8")

    canon_hit = sum(1 for k in canon_names if k in ops_health["by_store"] and (
        ops_health["by_store"][k]["mt_ord"] is not None
        or ops_health["by_store"][k]["tb_ord"] is not None
        or ops_health["by_store"][k]["jd_ord"] is not None
    ))
    summary = {
        "ok": True,
        "json_bytes": len(json_text.encode("utf-8")),
        "raw_audit_bytes": len(json.dumps(data["raw_audit"], ensure_ascii=False, separators=(",", ":")).encode("utf-8")),
        "sources_count": src1 + src2 + src3 + src4,
        "canon_stores_matched": f"{canon_hit}/{len(canon_names)}",
        "non_canon_active_stores": unmapped_active,
        "hidden_grand_total": hidden_fees["grand_total"],
        "hidden_monthly_est": hidden_fees["monthly_est"],
        "jzt_months": promo_deep["jzt_months"],
        "tb_zero_balance_stores": promo_deep["tb_balance"]["zero_count"],
        "tb_low_runway_stores": promo_deep["tb_balance"]["low_runway_count"],
        "ops_summary": ops_health["summary"],
        "missing_fixed_count": cost_gap["missing_fixed_count"],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
