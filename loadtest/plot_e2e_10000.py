#!/usr/bin/env python3
"""Buat grafik visual & tabel keberhasilan per endpoint untuk pengujian E2E 1.000 & 10.000 user.

Pemakaian:
  python loadtest/plot_e2e_10000.py
  python loadtest/plot_e2e_10000.py loadtest/results/e2e-1000-summary.json
  python loadtest/plot_e2e_10000.py loadtest/results/e2e-10000-summary.json
  python loadtest/plot_e2e_10000.py loadtest/results/k6-10000-summary.json
"""
import argparse
import csv
import json
import re
import shutil
from datetime import datetime
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import numpy as np


STEP_META = {
    'spa': ('1. SPA', 'GET / (SPA)'),
    'login': ('2. Login', 'POST /api/login'),
    'me': ('3. Profil', 'GET /api/me'),
    'exams': ('4. Daftar Ujian', 'GET /api/exams'),
    'assets': ('4b. CDN Manifest', 'GET /api/assets/list'),
    'cdn_static': ('4c. CDN Asset', 'GET /static/images/banner.svg'),
    'start': ('5. Mulai Sesi', 'POST /api/sessions/start'),
    'questions': ('6. Soal', 'GET /api/exams/:id/questions'),
    'session_get': ('6b. Status Sesi', 'GET /api/sessions/:id'),
    'autosave': ('7. Autosave', 'PUT /api/sessions/:id/answers'),
    'readback': ('8. Readback', 'GET /api/sessions/:id (readback)'),
    'finish': ('9. Finish & Skor', 'POST /api/sessions/:id/finish'),
    'logout': ('10. Logout', 'POST /api/logout'),
}
STEP_ORDER = list(STEP_META.keys())


def fmt_int(n) -> str:
    return f'{int(n):,}'.replace(',', '.')


def scenario_heading(users: int, conc, runner: str = 'Node E2E', explicit: str = '') -> str:
    if explicit:
        return explicit
    u_str = fmt_int(users)
    if users == 1000:
        return f'Skenario 1.000: Alur login → soal → autosave → finish ({runner}, concurrency={conc})'
    return f'Skenario {u_str}: {u_str} Iterasi E2E ({runner}, concurrency={conc})'


def parse_autoscale_log(log_path: Path):
    if not log_path.exists():
        return None
    points = []
    t0 = None
    pat = re.compile(
        r'^\[autoscale\s+([^\]]+)\]\s+'
        r'auth-service=(\d+)\(([\d.]+)%cpu\)\s*\|\s*'
        r'session-service=(\d+)\(([\d.]+)%cpu\)\s*\|\s*'
        r'exam-service=(\d+)\(([\d.]+)%cpu\)'
    )
    for line in log_path.read_text(encoding='utf-8', errors='ignore').splitlines():
        m = pat.match(line.strip())
        if not m:
            continue
        ts = datetime.fromisoformat(m.group(1).replace('Z', '+00:00')).timestamp()
        if t0 is None:
            t0 = ts
        points.append({
            'sec': ts - t0,
            'auth_n': int(m.group(2)),
            'auth_cpu': float(m.group(3)),
            'sess_n': int(m.group(4)),
            'sess_cpu': float(m.group(5)),
            'exam_n': int(m.group(6)),
            'exam_cpu': float(m.group(7)),
        })
    return points or None


def add_bar_labels(ax, bars, fmt='{:.0f}', color='#1E293B', fontsize=8, y_offset_ratio=0.015):
    ylim = ax.get_ylim()[1] or 1.0
    for b in bars:
        h = b.get_height()
        if h <= 0:
            continue
        ax.text(
            b.get_x() + b.get_width() / 2.0,
            h + ylim * y_offset_ratio,
            fmt.format(h),
            ha='center', va='bottom', fontsize=fontsize, fontweight='bold', color=color,
        )


def build_endpoint_rows(data: dict) -> list[dict]:
    """Ambil endpointStats langsung atau rekonstruksi secara akurat dari latencySummary + passed/failed."""
    if data.get('endpointStats'):
        return data['endpointStats']

    lat_map = data.get('latencySummary', {})
    users = int(data.get('users', 0) or 0)
    passed = int(data.get('passed', 0) or 0)
    failed = int(data.get('failed', 0) or 0)

    questions_per_user = 10
    if 'autosave' in lat_map and passed > 0:
        est_q = round(lat_map['autosave'].get('count', 0) / passed)
        if est_q >= 1:
            questions_per_user = est_q

    rows = []
    for step in STEP_ORDER:
        if step not in lat_map:
            continue
        m = lat_map[step]
        attempts = int(m.get('count', 0) or 0)
        stage, ep_label = STEP_META[step]
        if failed == 0:
            if step == 'spa':
                succeeded = 1
            elif step == 'autosave':
                succeeded = min(attempts, passed * questions_per_user)
            else:
                succeeded = min(attempts, passed)
            transient = max(0, attempts - succeeded)
            final_fail = 0
        else:
            # Konservatif untuk file lama yang memiliki kegagalan tanpa endpointStats rinci
            expected_ok = 1 if step == 'spa' else (passed * questions_per_user if step == 'autosave' else passed)
            succeeded = min(attempts, expected_ok)
            rem = max(0, attempts - succeeded)
            final_fail = min(rem, failed)
            transient = max(0, rem - final_fail)

        final_total = succeeded + final_fail
        rows.append({
            'step': step,
            'stage': stage,
            'endpoint': ep_label,
            'attempts': attempts,
            'succeeded': succeeded,
            'transientFailed': transient,
            'finalFailed': final_fail,
            'finalSuccessPct': round((100.0 * succeeded / final_total), 2) if final_total else 0.0,
            'attemptSuccessPct': round((100.0 * succeeded / attempts), 2) if attempts else 0.0,
            'avgMs': m.get('avgMs'),
            'p50Ms': m.get('p50Ms'),
            'p95Ms': m.get('p95Ms'),
            'p99Ms': m.get('p99Ms'),
            'maxMs': m.get('maxMs'),
        })
    return rows


def export_endpoint_tables(rows: list[dict], title: str, data: dict, out_dir: Path, prefix: str, archive: bool):
    if not rows:
        return

    users = int(data.get('users', 0) or 0)
    passed = int(data.get('passed', 0) or 0)
    failed = int(data.get('failed', 0) or 0)
    conc = data.get('concurrency', '-')
    elapsed = float(data.get('elapsedSeconds', 0) or 0)
    rps = data.get('throughputRps') or round((data.get('totalHttpRequests', 0) / max(0.01, elapsed)), 2)

    tot_attempts = sum(r['attempts'] for r in rows)
    tot_ok = sum(r['succeeded'] for r in rows)
    tot_retry = sum(r['transientFailed'] for r in rows)
    tot_fail = sum(r['finalFailed'] for r in rows)
    tot_final_pct = round((100.0 * tot_ok / max(1, tot_ok + tot_fail)), 2)
    tot_attempt_pct = round((100.0 * tot_ok / max(1, tot_attempts)), 2)

    # 1. CSV export
    csv_path = out_dir / f'{prefix}_endpoints.csv'
    with csv_path.open('w', newline='', encoding='utf-8') as f:
        w = csv.writer(f)
        w.writerow([
            'stage', 'endpoint', 'attempts', 'succeeded_http_200', 'transient_retry_errors',
            'final_failed', 'final_success_pct', 'attempt_success_pct',
            'avg_ms', 'p50_ms', 'p95_ms', 'p99_ms', 'max_ms',
        ])
        for r in rows:
            w.writerow([
                r['stage'], r['endpoint'], r['attempts'], r['succeeded'], r['transientFailed'],
                r['finalFailed'], r['finalSuccessPct'], r['attemptSuccessPct'],
                r.get('avgMs', ''), r.get('p50Ms', ''), r.get('p95Ms', ''), r.get('p99Ms', ''), r.get('maxMs', ''),
            ])
        w.writerow([
            'TOTAL', 'Seluruh Endpoint', tot_attempts, tot_ok, tot_retry,
            tot_fail, tot_final_pct, tot_attempt_pct, '', '', '', '', '',
        ])
    print(f'Tabel CSV endpoint disimpan ke : {csv_path}')

    # 2. Markdown export & stdout table
    md_lines = [
        f'### {title}',
        '',
        f'- **User Lulus Alur Lengkap:** {fmt_int(passed)}/{fmt_int(users)} ({100.0 * passed / max(1, users):.2f}%) | **Gagal User:** {failed}',
        f'- **Concurrency:** {conc} | **Durasi:** {elapsed:.2f}s | **Throughput:** {rps} req/s',
        '',
        '| Tahap | Endpoint | Percobaan | Sukses (HTTP 200) | Retry Transien | Gagal Final | Sukses Final (%) | Avg / p50 (ms) | p95 (ms) | p99 (ms) |',
        '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ]
    for r in rows:
        mid = r.get('avgMs') if r.get('avgMs') is not None else r.get('p50Ms', 0)
        mid_tag = 'avg' if r.get('avgMs') is not None else 'p50'
        md_lines.append(
            f"| {r['stage']} | `{r['endpoint']}` | {r['attempts']:,} | {r['succeeded']:,} | "
            f"{r['transientFailed']:,} | {r['finalFailed']:,} | {r['finalSuccessPct']:.2f}% | "
            f"{mid:.1f} ({mid_tag}) | {r.get('p95Ms', 0):.1f} | {r.get('p99Ms', 0):.1f} |"
        )
    md_lines.append(
        f"| **TOTAL** | **Seluruh Endpoint** | **{tot_attempts:,}** | **{tot_ok:,}** | "
        f"**{tot_retry:,}** | **{tot_fail:,}** | **{tot_final_pct:.2f}%** | - | - | - |"
    )
    md_text = '\n'.join(md_lines) + '\n'
    md_path = out_dir / f'{prefix}_endpoints.md'
    md_path.write_text(md_text, encoding='utf-8')
    print(f'Tabel MD endpoint disimpan ke  : {md_path}')
    print('\n' + md_text)

    # 3. PNG Table visual export
    fig_h = max(4.8, 1.85 + 0.38 * (len(rows) + 2))
    fig, ax = plt.subplots(figsize=(16, fig_h), dpi=160)
    ax.axis('off')

    ax.text(
        0.5, 0.965,
        f'Tabel Keberhasilan & Kegagalan Setiap Endpoint — {title}',
        ha='center', va='top', fontsize=13, fontweight='bold', color='#0F172A',
        transform=ax.transAxes,
    )
    ax.text(
        0.5, 0.915,
        f'Alur Sukses: {fmt_int(passed)}/{fmt_int(users)} user  |  Total Percobaan HTTP: {tot_attempts:,}  |  '
        f'HTTP 200 Sukses: {tot_ok:,}  |  Retry Transien (429/5xx): {tot_retry:,}  |  Gagal Final: {tot_fail:,}',
        ha='center', va='top', fontsize=9.8, color='#334155', fontweight='bold',
        transform=ax.transAxes,
    )

    col_labels = [
        'Tahap', 'Endpoint', 'Percobaan', 'Sukses\n(HTTP 200)',
        'Retry\nTransien', 'Gagal\nFinal', 'Sukses\nFinal (%)',
        'Avg / p50\n(ms)', 'p95\n(ms)', 'p99\n(ms)',
    ]
    cell_rows = []
    row_styles = []
    for i, r in enumerate(rows):
        mid = r.get('avgMs') if r.get('avgMs') is not None else (r.get('p50Ms') or 0)
        mid_tag = 'avg' if r.get('avgMs') is not None else 'p50'
        cell_rows.append([
            r['stage'],
            r['endpoint'],
            f"{r['attempts']:,}",
            f"{r['succeeded']:,}",
            f"{r['transientFailed']:,}",
            f"{r['finalFailed']:,}",
            f"{r['finalSuccessPct']:.2f}%",
            f"{mid:.1f} ({mid_tag})",
            f"{(r.get('p95Ms') or 0):.1f}",
            f"{(r.get('p99Ms') or 0):.1f}",
        ])
        if r['finalFailed'] > 0:
            row_styles.append('#FEE2E2')
        elif r['transientFailed'] > 0:
            row_styles.append('#FEF3C7')
        else:
            row_styles.append('#F8FAFC' if i % 2 == 0 else '#FFFFFF')

    cell_rows.append([
        'TOTAL', 'Seluruh Endpoint', f'{tot_attempts:,}', f'{tot_ok:,}',
        f'{tot_retry:,}', f'{tot_fail:,}', f'{tot_final_pct:.2f}%', '-', '-', '-',
    ])
    row_styles.append('#DCFCE7' if tot_fail == 0 else '#FEE2E2')

    col_widths = [0.11, 0.24, 0.085, 0.095, 0.08, 0.07, 0.085, 0.095, 0.07, 0.07]
    tbl = ax.table(
        cellText=cell_rows,
        colLabels=col_labels,
        colWidths=col_widths,
        loc='center',
        bbox=[0.01, 0.03, 0.98, 0.82],
    )
    tbl.auto_set_font_size(False)
    tbl.set_fontsize(8.6)

    for (row_idx, col_idx), cell in tbl.get_celld().items():
        cell.set_edgecolor('#CBD5E1')
        cell.set_linewidth(0.7)
        if row_idx == 0:
            cell.set_facecolor('#1E293B')
            cell.set_text_props(color='#FFFFFF', fontweight='bold', ha='center', va='center')
        else:
            bg = row_styles[row_idx - 1]
            cell.set_facecolor(bg)
            is_total = (row_idx == len(cell_rows))
            align = 'left' if col_idx in (0, 1) else 'right'
            weight = 'bold' if (is_total or col_idx in (1, 6)) else 'normal'
            txt_color = '#0F172A'
            if not is_total and col_idx == 5 and rows[row_idx - 1]['finalFailed'] > 0:
                txt_color = '#B91C1C'
                weight = 'bold'
            elif not is_total and col_idx == 4 and rows[row_idx - 1]['transientFailed'] > 0:
                txt_color = '#B45309'
                weight = 'bold'
            elif not is_total and col_idx == 6 and rows[row_idx - 1]['finalFailed'] == 0:
                txt_color = '#047857'
            cell.set_text_props(color=txt_color, fontweight=weight, ha=align, va='center')

    out_tbl = out_dir / f'{prefix}_endpoints_table.png'
    fig.savefig(out_tbl, dpi=160, bbox_inches='tight')
    print(f'Tabel PNG endpoint disimpan ke : {out_tbl}')
    if archive:
        stamp = datetime.now().strftime('%Y%m%d_%H%M%S')
        out_arch = out_dir / f'{prefix}_endpoints_table_{stamp}.png'
        shutil.copy2(out_tbl, out_arch)
    plt.close(fig)


def plot_node_summary(data: dict, out_dir: Path, autoscale_pts, archive: bool):
    plt.style.use('seaborn-v0_8-whitegrid' if 'seaborn-v0_8-whitegrid' in plt.style.available else 'default')
    fig = plt.figure(figsize=(16, 11.6), dpi=160)
    gs = fig.add_gridspec(3, 2, height_ratios=[0.40, 1.15, 1.15], hspace=0.58, wspace=0.22)

    users = int(data.get('users', 0) or 0)
    passed = int(data.get('passed', 0) or 0)
    failed = int(data.get('failed', 0) or 0)
    elapsed = data.get('elapsedSeconds', 0) or 1
    total_reqs = data.get('totalHttpRequests', 0)
    rps = data.get('throughputRps') or round(total_reqs / elapsed, 2)
    ups = data.get('throughputUsersPerSec', round(users / elapsed, 2))
    retries = data.get('retries', 0)
    conc = data.get('concurrency', '-')
    err_pct = (100.0 * failed / users) if users else 0.0
    retry_pct = (100.0 * retries / total_reqs) if total_reqs else 0.0
    status_counts = data.get('statusCounts', {})
    sc_label = scenario_heading(users, conc, 'Node E2E', data.get('scenarioLabel', ''))
    prefix = f'e2e_{users}'

    # ---- Banner KPI ----
    ax_hdr = fig.add_subplot(gs[0, :])
    ax_hdr.axis('off')
    title_status = 'LULUS' if failed == 0 else f'ADA {failed} GAGAL'
    ax_hdr.text(
        0.5, 0.80,
        f'Hasil Pengujian {sc_label}  —  [{title_status}]  |  WithCDN: {data.get("withCdn", False)}',
        ha='center', va='center', fontsize=13.5, fontweight='bold', color='#0F172A',
    )
    kpi_text = (
        f'Passed: {passed:,}/{users:,} ({100 - err_pct:.2f}%)   |   '
        f'Durasi: {elapsed:.1f}s ({elapsed/60:.1f} mnt)   |   '
        f'Throughput: {rps:.1f} req/s ({ups:.2f} user/s)   |   '
        f'Total HTTP: {total_reqs:,}   |   '
        f'Retry Transien: {retries} ({retry_pct:.2f}%)   |   '
        f'Generated: {data.get("generatedAt", "")[:19].replace("T", " ")}Z'
    )
    box_bg = '#ECFDF5' if failed == 0 else '#FEF2F2'
    box_ec = '#10B981' if failed == 0 else '#EF4444'
    ax_hdr.text(
        0.5, 0.24, kpi_text,
        ha='center', va='center', fontsize=10, fontweight='bold', color='#1E293B',
        bbox=dict(boxstyle='round,pad=0.55', facecolor=box_bg, edgecolor=box_ec, linewidth=1.4),
    )

    # ---- Panel 1: Response Time per Endpoint ----
    ax1 = fig.add_subplot(gs[1, 0])
    lat_map = data.get('latencySummary', {})
    step_order = [k for k in STEP_ORDER[1:] if k in lat_map]
    short_map = {
        'spa': 'GET /',
        'login': 'POST /login',
        'me': 'GET /me',
        'exams': 'GET /exams',
        'assets': 'GET /assets',
        'cdn_static': 'GET /static',
        'start': 'POST /start',
        'questions': 'GET /questions',
        'session_get': 'GET /sessions/:id',
        'autosave': 'PUT /answers',
        'readback': 'GET readback',
        'finish': 'POST /finish',
        'logout': 'POST /logout',
    }
    ep_short = [short_map.get(k, k) for k in step_order]
    x = np.arange(len(step_order))
    w = 0.27
    has_avg = any(lat_map[k].get('avgMs') is not None for k in step_order)
    mid_vals = [lat_map[k].get('avgMs') if has_avg else lat_map[k].get('p50Ms', 0) for k in step_order]
    mid_label = 'Avg (ms)' if has_avg else 'p50 / Median (ms)'
    p95_vals = [lat_map[k].get('p95Ms', 0) or 0 for k in step_order]
    p99_vals = [lat_map[k].get('p99Ms', 0) or 0 for k in step_order]

    b1 = ax1.bar(x - w, mid_vals, w, label=mid_label, color='#0EA5E9', edgecolor='#0369A1', linewidth=0.7)
    b2 = ax1.bar(x, p95_vals, w, label='p95 (ms)', color='#F59E0B', edgecolor='#B45309', linewidth=0.7)
    b3 = ax1.bar(x + w, p99_vals, w, label='p99 (ms)', color='#EF4444', edgecolor='#B91C1C', linewidth=0.7)
    ax1.set_title('Response Time per Endpoint (ms)', fontsize=11.5, fontweight='bold')
    ax1.set_ylabel('Response Time (ms)')
    ax1.set_xticks(x)
    ax1.set_xticklabels(ep_short, rotation=32, ha='right', fontsize=8)
    ymax1 = max(p99_vals + p95_vals + mid_vals + [100]) * 1.18
    ax1.set_ylim(0, ymax1)
    ax1.legend(loc='upper left', fontsize=8.5)
    ax1.grid(axis='y', linestyle='--', alpha=0.5)
    add_bar_labels(ax1, b1, '{:.0f}', '#0369A1', fontsize=6.5)
    add_bar_labels(ax1, b2, '{:.0f}', '#92400E', fontsize=6.5)
    add_bar_labels(ax1, b3, '{:.0f}', '#991B1B', fontsize=6.5)

    # ---- Panel 2: HTTP Status & Keberhasilan/Retry per Endpoint ----
    ax2 = fig.add_subplot(gs[1, 1])
    ep_rows = build_endpoint_rows(data)
    row_by_step = {r['step']: r for r in ep_rows}
    ok_counts = [row_by_step[k]['succeeded'] for k in step_order]
    retry_counts = [row_by_step[k]['transientFailed'] for k in step_order]
    fail_counts = [row_by_step[k]['finalFailed'] for k in step_order]

    b_ok = ax2.bar(x, ok_counts, width=0.55, label='Sukses (HTTP 200)', color='#10B981', edgecolor='#047857', linewidth=0.8)
    ax2.bar(x, retry_counts, width=0.55, bottom=ok_counts, label='Retry Transien', color='#F59E0B', edgecolor='#B45309', linewidth=0.8)
    b_bot = [o + r for o, r in zip(ok_counts, retry_counts)]
    ax2.bar(x, fail_counts, width=0.55, bottom=b_bot, label='Gagal Final', color='#EF4444', edgecolor='#B91C1C', linewidth=0.8)
    ax2.set_title('Sukses vs Retry vs Gagal Final per Endpoint', fontsize=11.5, fontweight='bold')
    ax2.set_ylabel('Jumlah Request HTTP')
    ax2.set_xticks(x)
    ax2.set_xticklabels(ep_short, rotation=32, ha='right', fontsize=8)
    ax2.set_ylim(0, max([o + r + f for o, r, f in zip(ok_counts, retry_counts, fail_counts)] + [10]) * 1.25)
    ax2.grid(axis='y', linestyle='--', alpha=0.5)
    ax2.legend(loc='upper left', fontsize=8)
    add_bar_labels(ax2, b_ok, '{:,.0f}', '#065F46', fontsize=7)
    status_str = '  |  '.join([f'HTTP {k}: {v:,}' for k, v in sorted(status_counts.items())])
    ax2.text(
        0.5, 0.90, status_str or 'No status counts',
        transform=ax2.transAxes, ha='center', fontsize=8.2, fontweight='bold', color='#1E293B',
        bbox=dict(boxstyle='round,pad=0.35', facecolor='#EEF2FF', edgecolor='#818CF8'),
    )

    # ---- Panel 3: Timeline Throughput & Response Time ----
    ax3 = fig.add_subplot(gs[2, 0])
    timeline = data.get('timeline') or []
    if timeline:
        secs = [p['sec'] for p in timeline]
        t_rps = [p['rps'] for p in timeline]
        t_avg = [p['avgMs'] for p in timeline]
        t_p95 = [p['p95Ms'] for p in timeline]
        t_p99 = [p['p99Ms'] for p in timeline]

        l1 = ax3.plot(secs, t_rps, color='#2563EB', linewidth=2.0, label='Throughput (req/s)')
        ax3.set_title('Throughput & Response Time Seiring Waktu (bucket 5s)', fontsize=11.5, fontweight='bold')
        ax3.set_xlabel('Detik sejak mulai')
        ax3.set_ylabel('Throughput (req/s)', color='#2563EB')
        ax3.tick_params(axis='y', labelcolor='#2563EB')
        ax3.grid(True, linestyle='--', alpha=0.45)

        ax3_r = ax3.twinx()
        l2 = ax3_r.plot(secs, t_avg, color='#10B981', linewidth=1.5, label='Avg (ms)')
        l3 = ax3_r.plot(secs, t_p95, color='#F59E0B', linewidth=1.5, label='p95 (ms)')
        l4 = ax3_r.plot(secs, t_p99, color='#EF4444', linewidth=1.3, linestyle='--', label='p99 (ms)')
        ax3_r.set_ylabel('Response Time (ms)', color='#B45309')
        lines = l1 + l2 + l3 + l4
        labels = [ln.get_label() for ln in lines]
        ax3.legend(lines, labels, loc='upper left', fontsize=8)
    else:
        max_vals = [lat_map[k].get('maxMs', 0) or 0 for k in step_order]
        bars_max = ax3.bar(x, max_vals, width=0.55, color='#EC4899', edgecolor='#9D174D', linewidth=0.8)
        ax3.set_title('Max Latency (ms) per Endpoint', fontsize=11.5, fontweight='bold')
        ax3.set_ylabel('Max Latency (ms)')
        ax3.set_xticks(x)
        ax3.set_xticklabels(ep_short, rotation=32, ha='right', fontsize=8)
        ax3.set_ylim(0, max(max_vals + [100]) * 1.2)
        ax3.grid(axis='y', linestyle='--', alpha=0.5)
        add_bar_labels(ax3, bars_max, '{:.0f}', '#831843', fontsize=7)

    # ---- Panel 4: Auto-Scaling Timeline (atau Error/Retry Rate) ----
    ax4 = fig.add_subplot(gs[2, 1])
    if autoscale_pts:
        as_sec = [p['sec'] for p in autoscale_pts]
        ax4.step(as_sec, [p['auth_n'] for p in autoscale_pts], where='post', label='auth-service (replika)', color='#2563EB', linewidth=2)
        ax4.step(as_sec, [p['sess_n'] for p in autoscale_pts], where='post', label='session-service (replika)', color='#16A34A', linewidth=2.2)
        ax4.step(as_sec, [p['exam_n'] for p in autoscale_pts], where='post', label='exam-service (replika)', color='#D97706', linewidth=2)
        ax4.set_title('Auto-Scaling Replika Container Selama Test (autoscale.log)', fontsize=11.5, fontweight='bold')
        ax4.set_xlabel('Detik pemantauan auto-scaler')
        ax4.set_ylabel('Jumlah Replika Container')
        ax4.set_ylim(0, max(max(p['sess_n'], p['auth_n'], p['exam_n']) for p in autoscale_pts) + 2)
        ax4.grid(True, linestyle='--', alpha=0.5)

        ax4_r = ax4.twinx()
        ax4_r.plot(as_sec, [p['sess_cpu'] for p in autoscale_pts], color='#86EFAC', alpha=0.75, linestyle=':', linewidth=1.6, label='session avg CPU%')
        ax4_r.set_ylabel('CPU % (session-service)', color='#15803D')
        h1, lb1 = ax4.get_legend_handles_labels()
        h2, lb2 = ax4_r.get_legend_handles_labels()
        ax4.legend(h1 + h2, lb1 + lb2, loc='upper left', fontsize=8)
    elif timeline:
        secs = [p['sec'] for p in timeline]
        err_series = [p['errorPct'] for p in timeline]
        ax4.plot(secs, err_series, color='#DC2626', linewidth=2, label='Error/Retry Rate (%)')
        ax4.fill_between(secs, err_series, color='#FCA5A5', alpha=0.35)
        ax4.set_title('Error / Retry Rate Seiring Waktu (%)', fontsize=11.5, fontweight='bold')
        ax4.set_xlabel('Detik sejak mulai')
        ax4.set_ylabel('Rate (%)')
        ax4.grid(True, linestyle='--', alpha=0.5)
        ax4.legend(loc='upper right', fontsize=8.5)
    else:
        cats = ['Sukses (HTTP 200)', 'Retry Transien', 'Gagal Final']
        vals = [status_counts.get('200', 0), retries, failed]
        cols = ['#10B981', '#F59E0B', '#EF4444']
        b_err = ax4.bar(cats, vals, width=0.5, color=cols, edgecolor='#1E293B', linewidth=0.8)
        ax4.set_title('Ringkasan Sukses, Retry Transien, & Kegagalan Final', fontsize=11.5, fontweight='bold')
        ax4.set_ylabel('Jumlah')
        ax4.set_ylim(0, max(vals + [10]) * 1.18)
        ax4.grid(axis='y', linestyle='--', alpha=0.5)
        add_bar_labels(ax4, b_err, '{:,.0f}', '#0F172A', fontsize=9)

    out_main = out_dir / f'{prefix}_graph.png'
    fig.savefig(out_main, dpi=160, bbox_inches='tight')
    print(f'Grafik {prefix} disimpan ke   : {out_main}')

    if archive:
        stamp = datetime.now().strftime('%Y%m%d_%H%M%S')
        out_arch = out_dir / f'{prefix}_graph_{stamp}.png'
        shutil.copy2(out_main, out_arch)
        print(f'Arsip grafik disimpan ke : {out_arch}')
    plt.close(fig)

    export_endpoint_tables(ep_rows, sc_label, data, out_dir, prefix, archive)


def plot_k6_summary(data: dict, out_dir: Path, autoscale_pts, archive: bool):
    plt.style.use('seaborn-v0_8-whitegrid' if 'seaborn-v0_8-whitegrid' in plt.style.available else 'default')
    m = data.get('metrics', {})
    iters = int(m.get('iterations', {}).get('count', 0))
    iter_rate = m.get('iterations', {}).get('rate', 0)
    reqs = int(m.get('http_reqs', {}).get('count', 0))
    rps = m.get('http_reqs', {}).get('rate', 0)
    retries = int(m.get('e2e_retries', {}).get('count', 0))
    err_rate_pct = 100.0 * m.get('http_req_failed', {}).get('value', 0)
    dur = m.get('http_req_duration', {})
    vus = int(m.get('vus_max', {}).get('max') or m.get('vus', {}).get('max') or 0)
    sc_label = scenario_heading(iters, vus or '-', 'Grafana k6')
    prefix = f'k6_{iters}' if iters else 'k6_10000'

    fig, axes = plt.subplots(2, 2, figsize=(15, 9.5), dpi=160)
    fig.suptitle(
        f'Hasil Pengujian {sc_label}\nThroughput: {rps:.1f} req/s ({iter_rate:.2f} user/s)  |  Total HTTP: {reqs:,}  |  Retry: {retries:,}',
        fontsize=13, fontweight='bold', y=0.98,
    )

    ax = axes[0, 0]
    stage_metrics = [
        ('Login\nPOST /api/login', m.get('e2e_login_ok', {}).get('value', 0) * 100),
        ('Autosave\nPUT /answers', m.get('e2e_autosave_ok', {}).get('value', 0) * 100),
        ('Readback\nGET /sessions/:id', m.get('e2e_readback_ok', {}).get('value', 0) * 100),
        ('Finish\nPOST /finish', m.get('e2e_finish_ok', {}).get('value', 0) * 100),
        ('Full E2E\nAlur Lengkap', m.get('e2e_flow_ok', {}).get('value', 0) * 100),
    ]
    labels = [x[0] for x in stage_metrics]
    vals = [x[1] for x in stage_metrics]
    bars = ax.bar(labels, vals, color='#10B981', edgecolor='#047857', width=0.5)
    ax.set_title('Tingkat Keberhasilan per Tahap Endpoint (%)', fontweight='bold')
    ax.set_ylim(0, 115)
    ax.set_ylabel('Pass Rate (%)')
    add_bar_labels(ax, bars, '{:.2f}%', '#065F46', fontsize=9)

    ax = axes[0, 1]
    rt_labels = ['Avg', 'Median (p50)', 'p90', 'p95']
    rt_vals = [dur.get('avg', 0), dur.get('med', 0), dur.get('p(90)', 0), dur.get('p(95)', 0)]
    bars = ax.bar(rt_labels, rt_vals, color=['#0EA5E9', '#22C55E', '#F59E0B', '#EF4444'], edgecolor='#1E293B', width=0.5)
    ax.set_title('Distribusi Response Time HTTP (ms)', fontweight='bold')
    ax.set_ylabel('Response Time (ms)')
    ax.set_ylim(0, max(rt_vals + [100]) * 1.2)
    add_bar_labels(ax, bars, '{:.1f} ms', '#0F172A', fontsize=9)

    ax = axes[1, 0]
    cats = ['Throughput\n(req/s)', 'Flow Rate\n(user/s)', 'Retry/Error\nHTTP (%)']
    v3 = [rps, iter_rate, err_rate_pct]
    bars = ax.bar(cats, v3, color=['#2563EB', '#6366F1', '#F97316'], edgecolor='#1E293B', width=0.45)
    ax.set_title(f'Throughput & Retry Rate (Retries: {retries})', fontweight='bold')
    ax.set_ylim(0, max(v3 + [10]) * 1.22)
    add_bar_labels(ax, bars, '{:.2f}', '#0F172A', fontsize=9)

    ax = axes[1, 1]
    if autoscale_pts:
        as_sec = [p['sec'] for p in autoscale_pts]
        ax.step(as_sec, [p['auth_n'] for p in autoscale_pts], where='post', label='auth-service', color='#2563EB', linewidth=2)
        ax.step(as_sec, [p['sess_n'] for p in autoscale_pts], where='post', label='session-service', color='#16A34A', linewidth=2.2)
        ax.step(as_sec, [p['exam_n'] for p in autoscale_pts], where='post', label='exam-service', color='#D97706', linewidth=2)
        ax.set_title('Auto-Scaling Replika Selama Test (autoscale.log)', fontweight='bold')
        ax.set_xlabel('Detik')
        ax.set_ylabel('Replika')
        ax.set_ylim(0, max(max(p['sess_n'], p['auth_n'], p['exam_n']) for p in autoscale_pts) + 2)
        ax.legend(loc='upper left', fontsize=8.5)
    else:
        ax.axis('off')
        ax.text(0.5, 0.5, f'Total Iterations: {iters:,}\nTotal HTTP Requests: {reqs:,}\nMax Latency: {dur.get("max", 0):.1f} ms',
                ha='center', va='center', fontsize=11, bbox=dict(boxstyle='round,pad=0.6', facecolor='#F8FAFC', edgecolor='#CBD5E1'))

    fig.tight_layout(rect=[0, 0, 1, 0.92])
    out_main = out_dir / f'{prefix}_graph.png'
    fig.savefig(out_main, dpi=160, bbox_inches='tight')
    print(f'Grafik {prefix} disimpan ke   : {out_main}')
    if archive:
        stamp = datetime.now().strftime('%Y%m%d_%H%M%S')
        out_arch = out_dir / f'{prefix}_graph_{stamp}.png'
        shutil.copy2(out_main, out_arch)
        print(f'Arsip grafik disimpan ke : {out_arch}')
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description='Generate visual charts & endpoint tables from 1,000 / 10,000-user CBT E2E outputs.')
    parser.add_argument('input', nargs='?', default='loadtest/results/e2e-10000-summary.json', help='Path to summary JSON')
    parser.add_argument('--out-dir', default='', help='Output directory (defaults to input parent)')
    parser.add_argument('--autoscale-log', default='', help='Path to autoscale.log')
    parser.add_argument('--archive', action='store_true', help='Also write a timestamped PNG copy for this run')
    args = parser.parse_args()

    src = Path(args.input)
    if not src.exists():
        raise SystemExit(f'File hasil test tidak ditemukan: {src}')

    out_dir = Path(args.out_dir) if args.out_dir else src.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    log_path = Path(args.autoscale_log) if args.autoscale_log else (src.parent / 'autoscale.log')
    autoscale_pts = parse_autoscale_log(log_path)

    data = json.loads(src.read_text(encoding='utf-8'))
    if 'latencySummary' in data and 'users' in data:
        plot_node_summary(data, out_dir, autoscale_pts, args.archive)
    elif 'metrics' in data:
        plot_k6_summary(data, out_dir, autoscale_pts, args.archive)
    else:
        raise SystemExit(f'Format JSON tidak dikenali di {src}')


if __name__ == '__main__':
    main()
