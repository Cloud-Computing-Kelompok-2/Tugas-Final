#!/usr/bin/env python3
"""Buat grafik + ringkasan per level dari keluaran k6 (--out json=...).

Pemakaian:  python3 loadtest/plot_results.py loadtest/results/raw.json.gz [folder_keluaran]
Keluaran:   stress_graph.png           (deret waktu: VU, throughput, avg/p95/p99, error rate)
            stress_stages_graph.png    (perbandingan tahap 10, 100, 500, 1000 VU)
            stress_per_stage_detail.png (grafik detail masing-masing tahap 10, 100, 500, 1000 VU)
            stage_summary.csv, dan tabel markdown di layar.
Butuh:      pip install matplotlib numpy
"""
import csv
import gzip
import json
import re
import sys
from collections import defaultdict
from datetime import datetime
from pathlib import Path

WANTED = ('http_reqs', 'http_req_duration', 'http_req_failed', '"vus"')
BIN = 5  # detik per titik grafik
ERR_LIMIT, P95_LIMIT = 0.01, 1000.0  # ambang "gagal": error >= 1% atau p95 >= 1000 ms
VU_LEVELS = (10, 100, 500, 1000)


def ts(s):
    s = re.sub(r'(\.\d{6})\d*', r'\1', s)  # nanodetik -> mikrodetik
    return datetime.fromisoformat(s).timestamp()


def pct(vals, p):
    if not vals:
        return float('nan')
    v = sorted(vals)
    return v[min(len(v) - 1, int(round(p / 100 * (len(v) - 1))))]


def avg(vals):
    return sum(vals) / len(vals) if vals else float('nan')


def load(path):
    op = gzip.open if str(path).endswith('.gz') else open
    pts = defaultdict(list)  # metric -> [(t, value, stage)]
    with op(path, 'rt', encoding='utf-8') as f:
        for line in f:
            if '"Point"' not in line or not any(w in line for w in WANTED):
                continue
            o = json.loads(line)
            m = o.get('metric')
            if m in ('http_reqs', 'http_req_duration', 'http_req_failed', 'vus'):
                d = o['data']
                pts[m].append((ts(d['time']), d['value'], (d.get('tags') or {}).get('stage', '')))
    return pts


def build_stage_timeseries(pts, target_level, bin_sec=5):
    prefix = f'{target_level}_'
    reqs = [(t, v) for t, v, s in pts['http_reqs'] if s.startswith(prefix)]
    durs = [(t, v) for t, v, s in pts['http_req_duration'] if s.startswith(prefix)]
    fails = [(t, v) for t, v, s in pts['http_req_failed'] if s.startswith(prefix)]
    if not reqs:
        return None
    t_start = min(t for t, _ in reqs)
    bins = defaultdict(lambda: {'n': 0, 'dur': [], 'fail': []})
    for t, v in reqs:
        bins[int((t - t_start) // bin_sec)]['n'] += v
    for t, v in durs:
        bins[int((t - t_start) // bin_sec)]['dur'].append(v)
    for t, v in fails:
        bins[int((t - t_start) // bin_sec)]['fail'].append(v)
    xs = sorted(bins)
    return {
        'sec': [x * bin_sec for x in xs],
        'rps': [bins[x]['n'] / bin_sec for x in xs],
        'avg': [avg(bins[x]['dur']) for x in xs],
        'p95': [pct(bins[x]['dur'], 95) for x in xs],
        'p99': [pct(bins[x]['dur'], 99) for x in xs],
        'err': [100 * sum(bins[x]['fail']) / len(bins[x]['fail']) if bins[x]['fail'] else 0.0 for x in xs],
    }


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    src = Path(sys.argv[1])
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else src.parent
    out.mkdir(parents=True, exist_ok=True)
    pts = load(src)
    if not pts['http_reqs']:
        sys.exit('Tidak ada data http_reqs di berkas ini. Pastikan memakai --out json=...')
    t0 = min(p[0] for p in pts['http_reqs'])

    # ---- 1. Deret waktu penuh per BIN detik ----
    bins = defaultdict(lambda: {'n': 0, 'dur': [], 'fail': [], 'vus': 0})
    stage_spans = defaultdict(list)
    for t, v, s in pts['http_reqs']:
        bins[int((t - t0) // BIN)]['n'] += v
        if s:
            stage_spans[s].append(t - t0)
    for t, v, _ in pts['http_req_duration']:
        bins[int((t - t0) // BIN)]['dur'].append(v)
    for t, v, _ in pts['http_req_failed']:
        bins[int((t - t0) // BIN)]['fail'].append(v)
    for t, v, _ in pts['vus']:
        b = bins[int((t - t0) // BIN)]
        b['vus'] = max(b['vus'], v)

    xs = sorted(bins)
    X = [x * BIN for x in xs]
    vus = [bins[x]['vus'] for x in xs]
    rps = [bins[x]['n'] / BIN for x in xs]
    avg_ms = [avg(bins[x]['dur']) for x in xs]
    p95 = [pct(bins[x]['dur'], 95) for x in xs]
    p99 = [pct(bins[x]['dur'], 99) for x in xs]
    err = [100 * sum(bins[x]['fail']) / len(bins[x]['fail']) if bins[x]['fail'] else 0 for x in xs]

    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    import numpy as np

    plt.style.use('seaborn-v0_8-whitegrid' if 'seaborn-v0_8-whitegrid' in plt.style.available else 'default')

    fig, ax = plt.subplots(4, 1, figsize=(13, 11), sharex=True, dpi=150)
    ax[0].plot(X, vus, color='#334155', lw=2)
    ax[0].fill_between(X, vus, color='#94A3B8', alpha=0.2)
    ax[0].set_ylabel('Virtual Users')

    # Beri arsiran & label tahap 10, 100, 500, 1000 VU
    shade_colors = {10: '#E0F2FE', 100: '#DCFCE7', 500: '#FEF3C7', 1000: '#FEE2E2'}
    for lv in VU_LEVELS:
        spans = stage_spans.get(f'{lv}_hold', [])
        if spans:
            x_a, x_b = min(spans), max(spans)
            for a in ax:
                a.axvspan(x_a, x_b, color=shade_colors[lv], alpha=0.45, zorder=0)
            ax[0].text((x_a + x_b) / 2, max(vus) * 0.92 if max(vus) else lv, f'{lv} VU\n(hold)',
                       ha='center', va='top', fontsize=8.5, fontweight='bold', color='#1E293B')

    ax[1].plot(X, rps, color='#2563EB', lw=1.8)
    ax[1].set_ylabel('Throughput (req/s)')

    ax[2].plot(X, avg_ms, label='avg', color='#10B981', lw=1.6)
    ax[2].plot(X, p95, label='p95', color='#F59E0B', lw=1.8)
    ax[2].plot(X, p99, label='p99', color='#DC2626', lw=1.4, ls='-')
    ax[2].axhline(P95_LIMIT, ls='--', color='#64748B', lw=1.0, label='Batas SLA 1000 ms')
    ax[2].set_ylabel('Response Time (ms)')
    ax[2].legend(loc='upper left', ncol=4, fontsize=8.5)

    ax[3].plot(X, err, color='#DC2626', lw=1.8, label='Error Rate (%)')
    ax[3].axhline(ERR_LIMIT * 100, ls='--', color='#64748B', lw=1.0, label='Batas Error 1%')
    ax[3].set_ylabel('Error Rate (%)')
    ax[3].set_xlabel('Detik sejak mulai')
    ax[3].set_ylim(bottom=-0.05, top=max(max(err) * 1.25, 1.5))
    ax[3].legend(loc='upper left', fontsize=8.5)

    for a in ax:
        a.grid(True, linestyle='--', alpha=0.45)

    fig.suptitle('Stress Test Portal Ujian CBT (10 -> 100 -> 500 -> 1000 VU)\nThroughput, Response Time (avg, p95, p99), & Error Rate',
                 fontsize=13, fontweight='bold')
    fig.tight_layout(rect=[0, 0, 1, 0.96])
    png = out / 'stress_graph.png'
    fig.savefig(png, dpi=150)
    plt.close(fig)

    # ---- Ringkasan per tahap ----
    st = defaultdict(lambda: {'t': [], 'n': 0, 'dur': [], 'fail': []})
    for t, v, s in pts['http_reqs']:
        st[s]['t'].append(t)
        st[s]['n'] += v
    for t, v, s in pts['http_req_duration']:
        st[s]['dur'].append(v)
    for t, v, s in pts['http_req_failed']:
        st[s]['fail'].append(v)

    def order(s):
        m = re.match(r'(\d+)_(ramp|hold)', s)
        return (int(m.group(1)), m.group(2) == 'hold') if m else (10 ** 9, False)

    rows, first_fail = [], None
    hold_rows = {}
    for s in sorted(st, key=order):
        d = st[s]
        span = (max(d['t']) - min(d['t'])) or 1
        e = sum(d['fail']) / len(d['fail']) if d['fail'] else 0
        r = {
            'tahap': s,
            'request': int(d['n']),
            'throughput_rps': round(d['n'] / span, 1),
            'avg_ms': round(sum(d['dur']) / len(d['dur']), 1) if d['dur'] else 0,
            'p95_ms': round(pct(d['dur'], 95), 1),
            'p99_ms': round(pct(d['dur'], 99), 1),
            'error_pct': round(100 * e, 2),
        }
        rows.append(r)
        if s.endswith('_hold'):
            lv_str = s.replace('_hold', '')
            if lv_str.isdigit():
                hold_rows[int(lv_str)] = r
            if first_fail is None and (e >= ERR_LIMIT or r['p95_ms'] >= P95_LIMIT):
                first_fail = s

    with open(out / 'stage_summary.csv', 'w', newline='', encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)

    # ---- 2. Grafik Perbandingan Tahap 10, 100, 500, 1000 VU ----
    present_levels = [lv for lv in VU_LEVELS if lv in hold_rows]
    stages_png = out / 'stress_stages_graph.png'
    if present_levels:
        fig2, axes2 = plt.subplots(1, 3, figsize=(16, 5.2), dpi=150)
        labels = [f'{lv} VU' for lv in present_levels]
        x2 = np.arange(len(present_levels))

        # Throughput
        rps_vals = [hold_rows[lv]['throughput_rps'] for lv in present_levels]
        b_rps = axes2[0].bar(x2, rps_vals, width=0.52, color='#2563EB', edgecolor='#1E3A8A')
        axes2[0].set_title('Throughput per Tahap (req/s)', fontweight='bold')
        axes2[0].set_xticks(x2)
        axes2[0].set_xticklabels(labels, fontweight='bold')
        axes2[0].set_ylabel('Throughput (req/s)')
        axes2[0].set_ylim(0, max(rps_vals + [10]) * 1.2)
        for b in b_rps:
            axes2[0].text(b.get_x() + b.get_width() / 2, b.get_height() + max(rps_vals) * 0.02,
                          f'{b.get_height():.1f}', ha='center', va='bottom', fontsize=9, fontweight='bold')

        # Response Time (avg, p95, p99)
        w2 = 0.25
        v_avg = [hold_rows[lv]['avg_ms'] for lv in present_levels]
        v_p95 = [hold_rows[lv]['p95_ms'] for lv in present_levels]
        v_p99 = [hold_rows[lv]['p99_ms'] for lv in present_levels]
        b_avg = axes2[1].bar(x2 - w2, v_avg, w2, label='avg', color='#10B981', edgecolor='#065F46')
        b_p95 = axes2[1].bar(x2, v_p95, w2, label='p95', color='#F59E0B', edgecolor='#92400E')
        b_p99 = axes2[1].bar(x2 + w2, v_p99, w2, label='p99', color='#EF4444', edgecolor='#991B1B')
        axes2[1].axhline(P95_LIMIT, ls='--', color='#64748B', lw=1.0, label='Batas 1000 ms')
        axes2[1].set_title('Response Time: avg, p95, p99 (ms)', fontweight='bold')
        axes2[1].set_xticks(x2)
        axes2[1].set_xticklabels(labels, fontweight='bold')
        axes2[1].set_ylabel('Response Time (ms)')
        ymax_rt = max(v_p99 + v_p95 + v_avg + [P95_LIMIT]) * 1.18
        axes2[1].set_ylim(0, ymax_rt)
        axes2[1].legend(fontsize=8.5)
        for grp in (b_avg, b_p95, b_p99):
            for b in grp:
                axes2[1].text(b.get_x() + b.get_width() / 2, b.get_height() + ymax_rt * 0.015,
                              f'{b.get_height():.0f}', ha='center', va='bottom', fontsize=7.5, fontweight='bold')

        # Error Rate
        v_err = [hold_rows[lv]['error_pct'] for lv in present_levels]
        b_err = axes2[2].bar(x2, v_err, width=0.52, color='#DC2626', edgecolor='#7F1D1D')
        axes2[2].axhline(ERR_LIMIT * 100, ls='--', color='#64748B', lw=1.0, label='Batas 1%')
        axes2[2].set_title('Error Rate per Tahap (%)', fontweight='bold')
        axes2[2].set_xticks(x2)
        axes2[2].set_xticklabels(labels, fontweight='bold')
        axes2[2].set_ylabel('Error Rate (%)')
        axes2[2].set_ylim(0, max(max(v_err) * 1.25, 1.5))
        axes2[2].legend(fontsize=8.5)
        for b in b_err:
            axes2[2].text(b.get_x() + b.get_width() / 2, b.get_height() + 0.04,
                          f'{b.get_height():.2f}%', ha='center', va='bottom', fontsize=9, fontweight='bold')

        fig2.suptitle('Ringkasan Stress Test per Tahap (Hold): 10, 100, 500, 1000 VU', fontsize=13.5, fontweight='bold')
        fig2.tight_layout(rect=[0, 0, 1, 0.93])
        fig2.savefig(stages_png, dpi=150)
        plt.close(fig2)

    # ---- 3. Grafik Detail Masing-Masing Tahap (10, 100, 500, 1000 VU) ----
    detail_png = out / 'stress_per_stage_detail.png'
    fig3, axes3 = plt.subplots(2, 2, figsize=(15, 9.5), dpi=150)
    for idx_lv, lv in enumerate(VU_LEVELS):
        ax_s = axes3[idx_lv // 2][idx_lv % 2]
        ts_data = build_stage_timeseries(pts, lv, bin_sec=BIN)
        if not ts_data:
            ax_s.axis('off')
            ax_s.text(0.5, 0.5, f'Tahap {lv} VU: data tidak ditemukan', ha='center', va='center')
            continue
        sec = ts_data['sec']
        l_rps = ax_s.plot(sec, ts_data['rps'], color='#2563EB', lw=1.8, label='Throughput (req/s)')
        ax_s.set_ylabel('Throughput (req/s)', color='#2563EB')
        ax_s.tick_params(axis='y', labelcolor='#2563EB')
        ax_s.set_xlabel('Detik di dalam tahap')
        ax_s.grid(True, linestyle='--', alpha=0.45)

        ax_r = ax_s.twinx()
        l_avg = ax_r.plot(sec, ts_data['avg'], color='#10B981', lw=1.4, label='avg (ms)')
        l_p95 = ax_r.plot(sec, ts_data['p95'], color='#F59E0B', lw=1.6, label='p95 (ms)')
        l_p99 = ax_r.plot(sec, ts_data['p99'], color='#DC2626', lw=1.4, ls='--', label='p99 (ms)')
        ax_r.set_ylabel('Response Time (ms)', color='#B45309')

        hr = hold_rows.get(lv, {})
        ax_s.set_title(
            f'Tahap {lv} VU  |  Hold: {hr.get("throughput_rps", 0)} req/s | '
            f'avg {hr.get("avg_ms", 0)}ms / p95 {hr.get("p95_ms", 0)}ms / p99 {hr.get("p99_ms", 0)}ms | '
            f'Err {hr.get("error_pct", 0):.2f}%',
            fontsize=9.8, fontweight='bold',
        )
        lines = l_rps + l_avg + l_p95 + l_p99
        ax_s.legend(lines, [ln.get_label() for ln in lines], loc='upper left', fontsize=7.5)

    fig3.suptitle('Detail Grafik Masing-Masing Tahap: 10, 100, 500, dan 1000 VU\n(Throughput, Response Time avg/p95/p99, & Error Rate)',
                  fontsize=13, fontweight='bold')
    fig3.tight_layout(rect=[0, 0, 1, 0.94])
    fig3.savefig(detail_png, dpi=150)
    plt.close(fig3)

    print('| Tahap | Request | Throughput (req/s) | Avg (ms) | p95 (ms) | p99 (ms) | Error (%) |')
    print('|---|---|---|---|---|---|---|')
    for r in rows:
        print(f"| {r['tahap']} | {r['request']} | {r['throughput_rps']} | {r['avg_ms']} | {r['p95_ms']} | {r['p99_ms']} | {r['error_pct']} |")
    print()
    print(f"Titik gagal (error >= {ERR_LIMIT*100:.0f}% atau p95 >= {P95_LIMIT:.0f} ms): "
          + (first_fail.replace('_hold', ' VU') if first_fail else 'tidak ada level yang melewati ambang'))
    print(f'Grafik timeline     : {png}')
    print(f'Grafik per tahap    : {stages_png}')
    print(f'Grafik detail tahap : {detail_png}')
    print(f'CSV                 : {out / "stage_summary.csv"}')


if __name__ == '__main__':
    main()
