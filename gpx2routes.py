#!/usr/bin/env python3
"""GPXの軌跡から、既存geojsonのルートを置き換えるgeojsonを作る（標高なし）

使い方:
  1回目  python gpx2routes.py 歩いた.gpx 基準.geojson
  2回目〜 python gpx2routes.py 歩いた.gpx

  1回目は自動で判断し、GPXの横に次の3つを作る。
    <GPX名>.geojson        ルートだけのgeojson
    <GPX名>-確認.html      確認用の地図
    <GPX名>-判断.ini       自動で判断した内容（ルートごとの設定）
  判断.ini を書き換えて再実行すると、その内容でgeojsonと地図を作り直す。
  判断.ini は上書きしない（作り直すときは --reset）。

オプション:
  --dry     確認一覧だけ表示して、ファイルは書かない
  --list    全点の一覧（番号・時刻・座標・印）も表示する
  --reset   判断.ini を自動の判断で作り直す（元のファイルは .bak に残す）
  -o パス   出力geojsonの場所を変える
  --no-html 確認用の地図を出さない
"""
import argparse
import configparser
import html
import json
import math
import re
import shutil
import sys
import unicodedata
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

JST = timezone(timedelta(hours=9))
DASHES = '‐‑‒–—―−－ーｰ'
WARN_GAP_M = 40    # 端点と最初・最後の点がこれ以上離れていたら注意
WARN_DEV_M = 50    # 既存ルートとのずれがこれ以上なら注意
WARN_MARK_M = 50   # 印と既存ポイントがこれ以上離れていたら注意

# [全体] の設定（判断.ini のキー名, 既定値, 説明）
GLOBAL_KEYS = [
    ('寄り道の距離', 15, '一度通った場所にこの距離(m)以内で戻ったら、その間を寄り道として外す。0で外さない（ルートごとにも指定可）'),
    ('端点から捨てる距離', 15, '端点（既存ポイント）からこの距離(m)以内の点は捨てる'),
    ('立ち止まりの間隔', 8, '直前の点からこの距離(m)以内の点は立ち止まりとして捨てる'),
    ('既存にないIDを読み替える距離', 50, '既存にないIDの印は、この距離(m)以内の既存ポイントに読み替える'),
    ('軌跡の最初と最後を端点とみなす距離', 50, '軌跡の最初・最後に印がなくても、この距離(m)以内に既存ポイントがあれば端点とみなす'),
]
YES = {'はい', 'する', 'true', 'yes', 'on', '1', 'o', '〇', '○'}
NO = {'いいえ', 'しない', 'false', 'no', 'off', '0', 'x', '×'}


# ---------- 距離 ----------
LAT0 = 35.0
KY = 111000.0
KX = KY * math.cos(math.radians(LAT0))


def set_origin(lat):
    global LAT0, KX
    LAT0 = lat
    KX = KY * math.cos(math.radians(lat))


def dist(a, b):
    """(緯度, 経度) 同士の距離 m"""
    return math.hypot((a[1] - b[1]) * KX, (a[0] - b[0]) * KY)


def seg_dist(p, a, b):
    px, py = p[1] * KX, p[0] * KY
    ax, ay = a[1] * KX, a[0] * KY
    bx, by = b[1] * KX, b[0] * KY
    dx, dy = bx - ax, by - ay
    L = dx * dx + dy * dy
    t = 0 if L == 0 else max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / L))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def poly_dist(p, poly):
    if len(poly) == 1:
        return dist(p, poly[0])
    return min(seg_dist(p, poly[i], poly[i + 1]) for i in range(len(poly) - 1))


def nearest_seg(p, poly):
    return min(range(len(poly) - 1), key=lambda i: seg_dist(p, poly[i], poly[i + 1]))


def length(poly):
    return sum(dist(poly[i], poly[i + 1]) for i in range(len(poly) - 1))


# ---------- 読み込み ----------
def local(tag):
    return tag.rsplit('}', 1)[-1]


def child_text(el, name):
    for c in el:
        if local(c.tag) == name:
            return (c.text or '').strip()
    return None


def parse_time(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace('Z', '+00:00'))
    except ValueError:
        return None


def read_gpx(path):
    root = ET.parse(path).getroot()
    pts, wpts = [], []
    for el in root.iter():
        t = local(el.tag)
        if t in ('trkpt', 'wpt'):
            p = {'lat': float(el.get('lat')), 'lon': float(el.get('lon')),
                 'time': parse_time(child_text(el, 'time')), 'name': child_text(el, 'name') or None}
            (pts if t == 'trkpt' else wpts).append(p)
    for i, p in enumerate(pts, 1):
        p['no'] = i
    # wpt の名前は、時刻（なければ位置）が一番近い trkpt に付ける
    for w in wpts:
        if not w['name'] or not pts:
            continue
        if w['time'] and all(p['time'] for p in pts):
            q = min(pts, key=lambda p: abs((p['time'] - w['time']).total_seconds()))
        else:
            q = min(pts, key=lambda p: dist((p['lat'], p['lon']), (w['lat'], w['lon'])))
        q['name'] = w['name'] if not q['name'] else q['name'] + ' / ' + w['name']
    return pts


def read_base(path):
    d = json.load(open(path, encoding='utf-8'))
    gps, routes = {}, {}
    for f in d['features']:
        pr = f.get('properties') or {}
        if pr.get('type') == 'ポイントGPS':
            c = f['geometry']['coordinates']
            gps[pr['id']] = (c[1], c[0])
        elif pr.get('type') == 'route':
            routes[pr['id']] = f
    return gps, routes


# ---------- 文字の整理 ----------
def norm(s):
    s = unicodedata.normalize('NFKC', s or '')
    s = re.sub(f'[{DASHES}]', '-', s)
    return re.sub(r'\s+', '', s).upper()


ID_LIKE = re.compile(r'^([A-Z]{1,2})-?(\d{1,3})$')


def resolve_id(n, gps):
    if n in gps:
        return n
    m = ID_LIKE.match(n)
    if not m:
        return None
    for cand in (f'{m[1]}-{m[2]}', f'{m[1]}-{int(m[2]):02d}', f'{m[1]}-{int(m[2])}'):
        if cand in gps:
            return cand
    return None


def nearest_gps(p, gps):
    best = min(gps, key=lambda k: dist(p, gps[k]))
    return best, dist(p, gps[best])


def parse_nos(s):
    """'21-40' や '26-32, 248' を番号のリストにする"""
    s = unicodedata.normalize('NFKC', s or '').replace('#', '')
    s = re.sub(r'[〜~～' + DASHES + ']', '-', s)
    out = []
    for part in re.split(r'[,、\s]+', s):
        if not part:
            continue
        a, _, b = part.partition('-')
        a = int(a)
        b = int(b) if b else a
        out.extend(range(min(a, b), max(a, b) + 1))
    return out


def fmt_range(nos):
    return f'{nos[0]}-{nos[-1]}' if nos else ''


def fmt_nos(nos):
    """番号の集合を '26-32, 248' の形にする"""
    nos = sorted(set(nos))
    parts, i = [], 0
    while i < len(nos):
        j = i
        while j + 1 < len(nos) and nos[j + 1] == nos[j] + 1:
            j += 1
        parts.append(str(nos[i]) if i == j else f'{nos[i]}-{nos[j]}')
        i = j + 1
    return ', '.join(parts)


def to_bool(s, default):
    if s is None or s.strip() == '':
        return default
    v = unicodedata.normalize('NFKC', s).strip().lower()
    if v in YES:
        return True
    if v in NO:
        return False
    raise ValueError(f'「はい」か「いいえ」で書いてください: {s}')


# ---------- 判断ファイル ----------
def load_ini(path):
    cp = configparser.ConfigParser(delimiters=('=',), comment_prefixes=('#', ';'),
                                   inline_comment_prefixes=('#',), interpolation=None, strict=False)
    cp.optionxform = str
    with open(path, encoding='utf-8-sig') as fp:
        cp.read_file(fp)
    return cp


# ---------- ルート1本を作る ----------
def build_route(rid, nos, rev, st, ctx):
    """nos: 歩いた順の番号列 / rev: 歩いた向きが既存IDと逆か / st: ルートの設定"""
    P, gps, routes = ctx['P'], ctx['gps'], ctx['routes']
    pr = routes[rid]['properties']
    s_id, e_id = pr['startPoint'], pr['endPoint']
    S, E = gps[s_id], gps[e_id]
    A, B = (E, S) if rev else (S, E)   # 歩いた順の始点・終点
    removed = []
    seq = [n for n in nos if n in P and n not in st['除外']]

    if st['端の行き過ぎを切る'] and len(seq) >= 3:
        # 前半は始点を最後に離れた点から、後半は終点に最初に着いた点まで。
        # 端点から「端点から捨てる距離」以内に入らなかったときは、一番近い点で切る
        h = len(seq) // 2
        first, second = range(0, h + 1), range(h, len(seq))
        near_a = [i for i in first if dist(P[seq[i]], A) < st['端点から捨てる距離']]
        near_b = [i for i in second if dist(P[seq[i]], B) < st['端点から捨てる距離']]
        s = near_a[-1] if near_a else min(first, key=lambda i: dist(P[seq[i]], A))
        e = near_b[0] if near_b else min(second, key=lambda i: dist(P[seq[i]], B))
        if s < e:
            if s > 0:
                removed.append((seq[0], seq[s - 1], '始点付近の寄り道・行き過ぎ'))
            if e < len(seq) - 1:
                removed.append((seq[e + 1], seq[-1], '終点付近の寄り道・行き過ぎ'))
            seq = seq[s:e + 1]

    loop_m = st['寄り道の距離']
    if loop_m > 0:
        out, i = [], 0
        while i < len(seq):
            out.append(seq[i])
            j = max((k for k in range(i + 1, len(seq)) if dist(P[seq[i]], P[seq[k]]) < loop_m), default=None)
            if j is not None and j > i + 1:
                far = max(dist(P[seq[i]], P[seq[k]]) for k in range(i + 1, j))
                why = f'寄り道 最大{far:.0f}m' if far >= loop_m * 2 else f'小さな戻り {far:.0f}m'
                removed.append((seq[i + 1], seq[j - 1], why))
                i = j
            else:
                i += 1
        seq = out

    trim_m, dup_m = st['端点から捨てる距離'], st['立ち止まりの間隔']
    while seq and dist(P[seq[0]], A) < trim_m:
        seq.pop(0)
    while seq and dist(P[seq[-1]], B) < trim_m:
        seq.pop()
    kept = []
    for n in seq:
        if not kept or dist(P[n], P[kept[-1]]) >= dup_m:
            kept.append(n)
    if rev:
        kept.reverse()
    line = [P[n] for n in kept]   # ここから既存IDの向き（startPoint → endPoint）

    # 端点のつなぎ方：「既存ルート」なら、端点側に既存ルートの線を足す
    old_full = [S] + [(c[1], c[0]) for c in routes[rid]['geometry']['coordinates']] + [E]
    added = {}
    if line and st['始点側'] == '既存ルート':
        i = nearest_seg(line[0], old_full)
        add = old_full[1:i + 1]
        line = add + line
        added[s_id] = len(add)
    if line and st['終点側'] == '既存ルート':
        i = nearest_seg(line[-1], old_full)
        add = old_full[i + 1:-1]
        line = line + add
        added[e_id] = len(add)

    coords = [[round(lon, 5), round(lat, 5)] for lat, lon in line]
    feature = {
        'type': 'Feature',
        'properties': {'type': 'route', 'id': rid, 'startPoint': s_id, 'endPoint': e_id,
                       'startPointGPS': pr['startPointGPS'], 'endPointGPS': pr['endPointGPS']},
        'geometry': {'type': 'LineString', 'coordinates': coords},
    }
    new_full = [S] + [(c[1], c[0]) for c in coords] + [E]
    dev = [poly_dist(p, old_full) for p in new_full]
    gaps = {s_id: dist(new_full[0], new_full[1]), e_id: dist(new_full[-2], new_full[-1])}
    stat = (f'{len(coords)}点（既存{len(old_full) - 2}点）  長さ {length(new_full):.0f}m（既存{length(old_full):.0f}m）'
            f'  ずれ 平均{sum(dev) / len(dev):.0f}m 最大{max(dev):.0f}m'
            f'  すき間 {s_id}側{gaps[s_id]:.0f}m {e_id}側{gaps[e_id]:.0f}m')
    warns = []
    if max(dev) > WARN_DEV_M:
        warns.append(f'既存ルートから最大 {max(dev):.0f}m ずれています')
    for gid, side in ((s_id, '始点側'), (e_id, '終点側')):
        if gid in added:
            warns.append(f'{gid}側は既存ルートの線を{added[gid]}点足してつないでいます')
        elif gaps[gid] > WARN_GAP_M:
            warns.append(f'{gid}側は最後の点から {gid} まで {gaps[gid]:.0f}m を直線でつないでいます'
                         f'（「{gid}側のつなぎ方 = 既存ルート」にもできます）')
    return {'feature': feature, 'kept': kept, 'removed': removed, 'stat': stat, 'warns': warns,
            'new': [list(p) for p in new_full], 'old': [list(p) for p in old_full]}


def walk_direction(nos, rid, ctx):
    """番号列の歩いた向きが、既存IDの向きと逆か"""
    P, gps = ctx['P'], ctx['gps']
    pr = ctx['routes'][rid]['properties']
    S, E = gps[pr['startPoint']], gps[pr['endPoint']]
    a, b = P[nos[0]], P[nos[-1]]
    return dist(a, E) + dist(b, S) < dist(a, S) + dist(b, E)


# ---------- メイン ----------
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('gpx', help='歩いたGPX')
    ap.add_argument('base', nargs='?', help='基準のgeojson（2回目以降は省略すると判断.iniに記録したものを使う）')
    ap.add_argument('-o', '--out')
    ap.add_argument('--dry', action='store_true')
    ap.add_argument('--list', action='store_true')
    ap.add_argument('--reset', action='store_true')
    ap.add_argument('--no-html', action='store_true')
    args = ap.parse_args()
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

    gpx_path = Path(args.gpx)
    ini_path = gpx_path.with_name(gpx_path.stem + '-判断.ini')
    ini = None
    if ini_path.exists():
        try:
            ini = load_ini(ini_path)
        except configparser.Error as e:
            if not args.reset:
                sys.exit(f'判断ファイルの書き方に誤りがあります: {ini_path}\n{e}')
    g = ini['全体'] if ini is not None and ini.has_section('全体') else {}
    base = args.base or g.get('基準geojson')
    if args.reset:   # 作り直すときは、基準geojson以外の判断は使わない
        ini, g = None, {}
    if not base:
        sys.exit('基準のgeojsonを指定してください（例: python gpx2routes.py 歩いた.gpx 基準.geojson）')
    base = str(Path(base).resolve())
    if not Path(base).exists():
        sys.exit(f'基準のgeojsonが見つかりません: {base}')

    gparam = {}
    for key, default, _ in GLOBAL_KEYS:
        v = g.get(key)
        gparam[key] = float(v) if v not in (None, '') else default

    gps, routes = read_base(base)
    pts = read_gpx(gpx_path)
    if not pts:
        sys.exit('GPXに軌跡の点がありません')
    set_origin(sum(p['lat'] for p in pts) / len(pts))
    P = {p['no']: (p['lat'], p['lon']) for p in pts}
    ctx = {'P': P, 'gps': gps, 'routes': routes}
    by_pair = {(f['properties']['startPoint'], f['properties']['endPoint']): rid for rid, f in routes.items()}
    warns = []

    def tstr(p):
        return p['time'].astimezone(JST).strftime('%H:%M:%S') if p['time'] else '--:--:--'

    print(f'判断ファイル: {ini_path}（{"読み込み" if ini is not None else "これから作成" if not args.dry else "なし"}）')
    print(f'基準geojson : {base}\n')

    # ---- 印 ----
    renames = {}   # 正規化した名前 or 番号(int) → ID or 'メモ'
    if ini is not None and ini.has_section('印の読み替え'):
        for k, v in ini['印の読み替え'].items():
            v = v.strip()
            key = int(k) if k.strip().isdigit() else norm(k)
            renames[key] = 'メモ' if v == 'メモ' else norm(v)

    print('■ 印')
    marks = []          # (番号, ID)
    mark_lines = []     # 判断.ini に書く印の一覧
    auto_renames = []   # (印の名前, ID, 説明)
    for p in pts:
        if not p['name']:
            continue
        n = norm(p['name'])
        loc = P[p['no']]
        note = ''
        r = renames.get(p['no'], renames.get(n))
        if r == 'メモ':
            pid = None
            note = '（判断ファイルでメモ扱い）'
        elif r:
            pid = resolve_id(r, gps)
            if pid is None:
                sys.exit(f'判断ファイルの読み替え先 {r} は基準geojsonにありません')
            note = '（判断ファイルで読み替え）'
        else:
            pid = resolve_id(n, gps)
            if pid is None and ID_LIKE.match(n):
                near, dd = nearest_gps(loc, gps)
                if dd <= gparam['既存にないIDを読み替える距離']:
                    pid = near
                    note = f'※既存にないID → 近くの {near}（{dd:.0f}m）と読み替え'
                    warns.append(f'#{p["no"]}「{p["name"]}」は既存にないIDのため {near} と読み替えました（{dd:.0f}m）')
                    auto_renames.append((p['name'], near, f'自動：既存にないIDのため、{dd:.0f}m先の{near}と読み替え'))
                else:
                    note = f'※既存にないID（近くの {near} は {dd:.0f}m）→ メモ扱い'
                    warns.append(f'#{p["no"]}「{p["name"]}」は既存にないIDで、近くにポイントもありません')
        if pid:
            dd = dist(loc, gps[pid])
            if dd > WARN_MARK_M and not note:
                note = f'※既存ポイントから {dd:.0f}m'
                warns.append(f'#{p["no"]}「{p["name"]}」は既存ポイント {pid} から {dd:.0f}m 離れています')
            line = f'#{p["no"]:<4} {tstr(p)}  {p["name"]} → {pid}（ポイントから{dd:.0f}m）{note}'
            marks.append((p['no'], pid))
        else:
            line = f'#{p["no"]:<4} {tstr(p)}  {p["name"]}（メモ）{note}'
        print('  ' + line)
        mark_lines.append(line)

    for no, where in ((pts[0]['no'], '最初'), (pts[-1]['no'], '最後')):
        near, dd = nearest_gps(P[no], gps)
        edge = (marks[0] if where == '最初' else marks[-1]) if marks else None
        if dd <= gparam['軌跡の最初と最後を端点とみなす距離'] and (edge is None or edge[1] != near):
            if where == '最初':
                marks.insert(0, (no, near))
            else:
                marks.append((no, near))
            line = f'#{no:<4} 軌跡の{where}の点 → {near}（{dd:.0f}m）とみなす'
            print('  ' + line)
            mark_lines.append(line)

    # ---- 区間（自動） ----
    print('\n■ 区間')
    auto = {}      # rid → (番号列, 逆向きか, 由来)
    unused = []
    for (a, A), (b, B) in zip(marks, marks[1:]):
        label = f'#{a}〜#{b}  {A} → {B}'
        if A == B:
            unused.append(f'{label}  同じ点に戻っただけ')
            continue
        if (A, B) in by_pair:
            rid, rev = by_pair[(A, B)], False
        elif (B, A) in by_pair:
            rid, rev = by_pair[(B, A)], True
        else:
            unused.append(f'{label}  既存ルートなし')
            warns.append(f'{label} は既存ルートがないため使っていません'
                         '（使うときは判断ファイルに [ルートID] の欄を作り「区間」に番号を書く）')
            continue
        if rid in auto:
            unused.append(f'{label}  {rid} の2回目')
            continue
        auto[rid] = (list(range(a, b + 1)), rev, label)
    for u in unused:
        print('  使わない: ' + u)

    # ---- ルートごとの設定（自動 ＋ 判断ファイル） ----
    plans = {}   # rid → (番号列, 逆向きか, 由来, 設定)
    ini_routes = [s for s in ini.sections() if s.startswith('route_')] if ini is not None else []
    for rid in ini_routes:
        if rid not in routes:
            sys.exit(f'判断ファイルの [{rid}] は基準geojsonにないルートです')
    for rid in list(auto) + [r for r in ini_routes if r not in auto]:
        sec = ini[rid] if rid in ini_routes else {}
        pr = routes[rid]['properties']
        s_id, e_id = pr['startPoint'], pr['endPoint']
        try:
            use = to_bool(sec.get('使う'), True)
            st = {
                '除外': set(parse_nos(sec.get('除外', ''))),
                '寄り道の距離': float(sec.get('寄り道の距離') or gparam['寄り道の距離']),
                '端点から捨てる距離': gparam['端点から捨てる距離'],
                '立ち止まりの間隔': gparam['立ち止まりの間隔'],
                '端の行き過ぎを切る': to_bool(sec.get('端の行き過ぎを切る'), True),
                '始点側': (sec.get(f'{s_id}側のつなぎ方') or '直線').strip(),
                '終点側': (sec.get(f'{e_id}側のつなぎ方') or '直線').strip(),
            }
            rng = sec.get('区間')
            nos = parse_nos(rng) if rng else None
        except ValueError as e:
            sys.exit(f'判断ファイルの [{rid}] に誤りがあります: {e}')
        for side in ('始点側', '終点側'):
            if st[side] not in ('直線', '既存ルート'):
                sys.exit(f'判断ファイルの [{rid}] のつなぎ方は「直線」か「既存ルート」で書いてください: {st[side]}')
        if not use:
            print(f'  使わない: {rid}（判断ファイルで「使う = いいえ」）')
            continue
        if nos:
            nos = [n for n in nos if n in P]
            if len(nos) < 2:
                sys.exit(f'判断ファイルの [{rid}] の区間に点がありません')
            if rid in auto and nos == auto[rid][0]:
                rev, origin = auto[rid][1], auto[rid][2]
            else:
                rev, origin = walk_direction(nos, rid, ctx), f'#{nos[0]}〜#{nos[-1]}  判断ファイルで指定'
        elif rid in auto:
            nos, rev, origin = auto[rid]
        else:
            warns.append(f'判断ファイルの [{rid}] に「区間」がなく、自動でも見つからないため作っていません')
            continue
        if ini is not None and rid not in ini_routes:
            warns.append(f'{rid} は判断ファイルにないため自動の設定で作りました（--reset で判断ファイルを作り直せます）')
        plans[rid] = (nos, rev, origin, st)

    # ---- 作る ----
    print('\n■ ルート')
    results = {}
    for rid, (nos, rev, origin, st) in plans.items():
        r = build_route(rid, nos, rev, st, ctx)
        results[rid] = r
        print(f'  {rid}  （{origin}）')
        print(f'      {r["stat"]}')
        for x, y, why in r['removed']:
            print(f'      外した点 #{x}（{why}）' if x == y else f'      外した点 #{x}〜#{y}（{why}）')
        if st['除外']:
            print(f'      除外指定 {fmt_nos(st["除外"])}')
        for w in r['warns']:
            warns.append(f'{rid}: {w}')

    if args.list:
        print('\n■ 全点')
        for p in pts:
            print(f'  #{p["no"]:<4} {tstr(p)}  {p["lat"]:.6f} {p["lon"]:.6f}  {p["name"] or ""}')

    print('\n■ 確認してほしいこと')
    for w in warns or ['特になし']:
        print('  - ' + w)

    if args.dry:
        return
    out = Path(args.out) if args.out else gpx_path.with_suffix('.geojson')
    with open(out, 'w', encoding='utf-8') as fp:
        json.dump({'type': 'FeatureCollection', 'features': [r['feature'] for r in results.values()]},
                  fp, ensure_ascii=False, indent=2)
    print(f'\n出力: {out}（{len(results)}ルート）')
    if not args.no_html:
        h = out.with_name(out.stem + '-確認.html')
        write_html(h, out.name, pts, gps, results)
        print(f'確認用の地図: {h}')
    if ini is None:
        if args.reset and ini_path.exists():
            bak = ini_path.with_name(ini_path.name + '.bak')
            shutil.copyfile(ini_path, bak)
            print(f'元の判断ファイルを残しました: {bak}')
        write_ini(ini_path, gpx_path, base, gparam, mark_lines, auto_renames, unused, plans, results, routes)
        print(f'判断ファイル: {ini_path}（書き換えて再実行すると、その内容で作り直します）')


def write_ini(path, gpx_path, base, gparam, mark_lines, auto_renames, unused, plans, results, routes):
    L = [
        f'# {gpx_path.name} からルートを作るときの判断ファイル（gpx2routes.py）',
        f'# 作成 {datetime.now(JST):%Y-%m-%d %H:%M}',
        '#',
        '# 書き換えて、もう一度 gpx2routes.py を実行すると、その内容で geojson と確認用の地図を作り直します。',
        '# 「#」から後ろは説明です（読み込まれません）。',
        '# 番号（#123）はGPXの全trkptを先頭から数えた通し番号です。確認用の地図で点にマウスを当てると出ます。',
        '# 番号の範囲は「21-40」、複数なら「26-32, 248」のように書きます。',
        '',
        '[全体]',
        f'基準geojson = {base}',
    ]
    for key, _, desc in GLOBAL_KEYS:
        v = gparam[key]
        L.append(f'{key} = {int(v) if v == int(v) else v}    # {desc}')
    L += ['', '[印の読み替え]',
          '# 印の名前 = 既存ポイントID と書くと読み替えます。メモ扱いにするときは「= メモ」。',
          '# 名前の代わりに番号でも書けます（例: 274 = B-34）。']
    for name, pid, desc in auto_renames:
        L.append(f'{name} = {pid}    # {desc}')
    L.append('#')
    L.append('# GPXの印の一覧:')
    L += [f'#   {m}' for m in mark_lines]
    if unused:
        L += ['#', '# 使わなかった区間（使うときは、下に [ルートID] の欄を作り「区間」に番号を書く）:']
        L += [f'#   {u}' for u in unused]
    for rid, (nos, rev, origin, st) in plans.items():
        r = results[rid]
        pr = routes[rid]['properties']
        s_id, e_id = pr['startPoint'], pr['endPoint']
        L += ['', f'[{rid}]', f'# 自動の結果：{r["stat"]}', f'# 歩いた区間：{origin}']
        for x, y, why in r['removed']:
            L.append(f'# 自動で外した点：#{x}（{why}）' if x == y else f'# 自動で外した点：#{x}〜#{y}（{why}）')
        for w in r['warns']:
            L.append(f'# ※{w}')
        lm = st['寄り道の距離']
        L += [
            '使う = はい    # いいえ にすると出力しない',
            f'区間 = {fmt_range(nos)}    # このルートに使う点の範囲（歩いた順）',
            f'除外 = {fmt_nos(st["除外"])}    # 使わない点の番号',
            f'寄り道の距離 = {int(lm) if lm == int(lm) else lm}    # 角が削られるなら小さく、0で寄り道を外さない',
            f'端の行き過ぎを切る = {"はい" if st["端の行き過ぎを切る"] else "いいえ"}',
            f'{s_id}側のつなぎ方 = {st["始点側"]}    # 直線 / 既存ルート',
            f'{e_id}側のつなぎ方 = {st["終点側"]}    # 直線 / 既存ルート',
        ]
    path.write_text('\n'.join(L) + '\n', encoding='utf-8')


def write_html(path, title, pts, gps, results):
    lats = [p['lat'] for p in pts]
    lons = [p['lon'] for p in pts]
    pad = 0.003
    near_gps = {k: v for k, v in gps.items()
                if min(lats) - pad <= v[0] <= max(lats) + pad and min(lons) - pad <= v[1] <= max(lons) + pad}
    data = {
        'track': [[p['lat'], p['lon'], p['no'],
                   p['time'].astimezone(JST).strftime('%H:%M:%S') if p['time'] else '', p['name'] or ''] for p in pts],
        'gps': near_gps,
        'routes': [{'id': rid, 'new': r['new'], 'old': r['old'], 'kept': r['kept']} for rid, r in results.items()],
    }
    doc = f'''<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><title>{html.escape(title)} 確認用</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>
html,body,#map{{height:100%;margin:0;font-family:sans-serif}}
.legend{{background:#fff;padding:6px 10px;border-radius:4px;line-height:1.6;font-size:13px;box-shadow:0 1px 4px #0004}}
.legend i{{display:inline-block;width:24px;height:0;margin-right:6px;vertical-align:middle}}
.lbl{{background:none;border:none;box-shadow:none;font-weight:bold;font-size:12px;text-shadow:0 0 3px #fff,0 0 3px #fff}}
.lbl.mark{{color:#c00}}
</style></head><body><div id="map"></div>
<script>
const D = {json.dumps(data, ensure_ascii=False)};
const map = L.map('map');
L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/std/{{z}}/{{x}}/{{y}}.png',
  {{attribution:'<a href="https://maps.gsi.go.jp/development/ichiran.html">国土地理院</a>', maxZoom:18}}).addTo(map);
const trk = L.layerGroup().addTo(map), oldL = L.layerGroup().addTo(map), newL = L.layerGroup().addTo(map),
      ptL = L.layerGroup().addTo(map), gpsL = L.layerGroup().addTo(map);
L.polyline(D.track.map(t => [t[0], t[1]]), {{color:'#888', weight:2}}).addTo(trk);
const used = new Set(D.routes.flatMap(r => r.kept));
for (const t of D.track) {{
  const m = L.circleMarker([t[0], t[1]], {{radius: t[4] ? 6 : 3, color: t[4] ? '#c00' : (used.has(t[2]) ? '#d40' : '#999'),
    weight:1, fillOpacity: used.has(t[2]) ? 0.9 : 0.3}});
  if (t[4]) m.bindTooltip(`#${{t[2]}} ${{t[4]}}`, {{permanent:true, direction:'right', className:'lbl mark'}});
  else m.bindTooltip(`#${{t[2]}} ${{t[3]}}`);
  m.addTo(ptL);
}}
for (const r of D.routes) {{
  L.polyline(r.old, {{color:'#06c', weight:4, dashArray:'6 6', opacity:0.8}}).bindTooltip('既存 ' + r.id).addTo(oldL);
  L.polyline(r.new, {{color:'#e00', weight:4, opacity:0.8}}).bindTooltip('新 ' + r.id).addTo(newL);
}}
for (const [k, v] of Object.entries(D.gps)) {{
  L.circleMarker(v, {{radius:5, color:'#000', fillColor:'#ff0', fillOpacity:1, weight:2}})
    .bindTooltip(k, {{permanent:true, direction:'left', className:'lbl'}}).addTo(gpsL);
}}
map.fitBounds(L.polyline(D.track.map(t => [t[0], t[1]])).getBounds(), {{padding:[20,20]}});
L.control.layers(null, {{'GPX軌跡':trk, 'GPXの点（番号）':ptL, '既存ルート（青点線）':oldL, '新ルート（赤）':newL, '既存ポイント':gpsL}}).addTo(map);
const lg = L.control({{position:'bottomleft'}});
lg.onAdd = () => {{ const d = L.DomUtil.create('div', 'legend'); d.innerHTML =
  '<i style="border-top:4px solid #e00"></i>新ルート<br><i style="border-top:4px dashed #06c"></i>既存ルート<br>' +
  '<i style="border-top:2px solid #888"></i>GPX軌跡（灰の点＝使わなかった点）'; return d; }};
lg.addTo(map);
</script></body></html>
'''
    path.write_text(doc, encoding='utf-8')


if __name__ == '__main__':
    main()
