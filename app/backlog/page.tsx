'use client';

import { useEffect, useState, useMemo, Fragment } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
async function fetchAll<T>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>
): Promise<T[]> {
  const out: T[] = [];
  const size = 1000;
  for (let from = 0; ; from += size) {
    const { data, error } = await build(from, from + size - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < size) break;
  }
  return out;
}

const CACHE_KEY = 'backlog_cache_v2';
type Necessary = 'HIGH' | 'MEDIUM' | 'LOW' | 'NA';

const NECESSARY_STYLE: Record<Necessary, { label: string; bg: string; color: string }> = {
  HIGH:   { label: 'High',   bg: '#fee2e2', color: '#991b1b' },
  MEDIUM: { label: 'Medium', bg: '#ffedd5', color: '#9a3412' },
  LOW:    { label: 'Low',    bg: '#dcfce7', color: '#166534' },
  NA:     { label: '—',      bg: '#f1f5f9', color: '#64748b' },
};

function getNecessary(left: number, total: number): Necessary {
  if (left <= 3) return 'HIGH';          // sót tuyệt đối ≤ 3
  if (total <= 0) return 'NA';           // chưa biết tổng đơn thì không tính được tỷ lệ
  const pct = (left / total) * 100;
  if (pct < 20) return 'HIGH';
  if (pct <= 70) return 'MEDIUM';
  return 'LOW';
}

type BacklogRow = {
  tracking: string;
  to_code: string;
  group_code: string;
  closed_at: string | null;
  wms_status: string | null;
  scanned_at: string | null;
};

type TOGroup = {
  to_code: string;
  group_code: string;
  closed_at: string | null;
  total: number;
  backlogCount: number;
  items: BacklogRow[];
  necessary: Necessary;
};

export default function BacklogPage() {
  const [rows, setRows] = useState<BacklogRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [dateFilter, setDateFilter] = useState<string>('');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [syncing, setSyncing] = useState(false);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'TRACKING' | 'TO'>('TRACKING');
  const [expandedTO, setExpandedTO] = useState<string | null>(null);
  const [totalMap, setTotalMap] = useState<Map<string, number>>(new Map());

  async function load(forceRefresh = false, overrides?: { lastSync?: string }) {
    setLoading(true);
    try {
      if (!forceRefresh) {
        try {
          const cached = sessionStorage.getItem(CACHE_KEY);
          if (cached) {
            const parsed = JSON.parse(cached);
            const age = Date.now() - (parsed.ts || 0);
            if (age < 5 * 60 * 1000) {
              setRows(parsed.rows || []);
              if (parsed.lastSync) setLastSync(parsed.lastSync);
              setLoading(false);
              return;
            }
          }
        } catch (e) {
          console.error('[cache read]', e);
        }
      }

      // 1. Lấy pending_orders (phân trang, vượt giới hạn 1000 dòng)
const pendingList = await fetchAll<{ tracking: string; status: string | null }>((f, t) =>
  supabase
    .from('pending_orders')
    .select('tracking, status')
    .order('tracking', { ascending: true })
    .range(f, t)
);

if (pendingList.length === 0) {
  setRows([]);
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({
      rows: [], lastSync: overrides?.lastSync ?? lastSync, ts: Date.now(),
    }));
  } catch {}
  setLoading(false);
  return;
}

      const pendingMap = new Map<string, string | null>();
      for (const p of pendingList) pendingMap.set(p.tracking, p.status);
      const pendingTrackings = Array.from(pendingMap.keys());

      // 2. Tìm TO trong scan_logs (phân trang)
      const trackingInfo = new Map<string, { to_code: string; scanned_at: string | null }>();
      for (let i = 0; i < pendingTrackings.length; i += 500) {
        const batch = pendingTrackings.slice(i, i + 500);
        const PAGE_SIZE = 1000;
        let from = 0;
        while (true) {
          const { data: scans, error: scanErr } = await supabase
            .from('scan_logs')
            .select('tracking, to_code, scanned_at')
            .in('tracking', batch)
            .not('to_code', 'is', null)
            .order('tracking', { ascending: true })
            .order('scanned_at', { ascending: true })
            .range(from, from + PAGE_SIZE - 1);
          if (scanErr) throw scanErr;
          if (!scans || scans.length === 0) break;

          for (const s of scans) {
            if (!s.to_code) continue;
            if (!trackingInfo.has(s.tracking)) {
              trackingInfo.set(s.tracking, { to_code: s.to_code, scanned_at: s.scanned_at });
            }
          }
          if (scans.length < PAGE_SIZE) break;
          from += PAGE_SIZE;
        }
      }

      const toCodesSet = new Set<string>();
      for (const info of trackingInfo.values()) toCodesSet.add(info.to_code);
      const toCodes = Array.from(toCodesSet);

      if (toCodes.length === 0) {
        setRows([]);
        try {
          sessionStorage.setItem(CACHE_KEY, JSON.stringify({
            rows: [], lastSync: overrides?.lastSync ?? lastSync, ts: Date.now(),
          }));
        } catch {}
        setLoading(false);
        return;
      }

      // 3. Lấy thông tin TO (batch 50 — tránh .in() bị cắt)
      const toMap = new Map<string, { group_code: string; closed_at: string | null }>();
      for (let i = 0; i < toCodes.length; i += 50) {
        const batch = toCodes.slice(i, i + 50);
        const { data: tos, error: toErr } = await supabase
          .from('transfer_orders')
          .select('to_code, group_code, status, closed_at')
          .in('to_code', batch)
          .eq('status', 'CLOSED');
        if (toErr) throw toErr;
        for (const t of tos || []) {
          toMap.set(t.to_code, { group_code: t.group_code, closed_at: t.closed_at });
        }
      }
      // 3.5. Lấy tổng số đơn unique mỗi TO
      const totals = new Map<string, number>();
      for (let i = 0; i < toCodes.length; i += 50) {
      const batch = toCodes.slice(i, i + 50);
      const { data, error } = await supabase.rpc('count_to_trackings', { p_to_codes: batch });
      if (error) throw error;
      for (const row of data || []) {
      totals.set(row.to_code, row.total);
    }
  }
setTotalMap(totals);

      // 4. Build rows phẳng
      const result: BacklogRow[] = [];
      for (const tracking of pendingTrackings) {
        const info = trackingInfo.get(tracking);
        if (!info) continue;
        const toInfo = toMap.get(info.to_code);
        if (!toInfo) continue;

        result.push({
          tracking,
          to_code: info.to_code,
          group_code: toInfo.group_code,
          closed_at: toInfo.closed_at,
          wms_status: pendingMap.get(tracking) ?? null,
          scanned_at: info.scanned_at,
        });
      }

      result.sort((a, b) => {
        if (a.closed_at && b.closed_at) {
          const diff = new Date(b.closed_at).getTime() - new Date(a.closed_at).getTime();
          if (diff !== 0) return diff;
        }
        if (a.to_code !== b.to_code) return a.to_code.localeCompare(b.to_code);
        return a.tracking.localeCompare(b.tracking);
      });

      setRows(result);

      try {
        sessionStorage.setItem(CACHE_KEY, JSON.stringify({
          rows: result, lastSync: overrides?.lastSync ?? lastSync, ts: Date.now(),
        }));
      } catch (e) {
        console.error('[cache write]', e);
      }
    } catch (e: any) {
      console.error('[backlog load]', e);
      alert('Lỗi tải dữ liệu: ' + (e?.message || e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  async function handleSync() {
    setSyncing(true);
    try {
      const res = await fetch('/api/sync-pending');
      const data = await res.json();
      if (data.ok) {
        const syncTime = `${data.count} đơn · ${new Date().toLocaleString('vi-VN')}`;
        setLastSync(syncTime);
        await load(true, { lastSync: syncTime });
      } else {
        alert('Sync lỗi: ' + data.error);
      }
    } catch (e: any) {
      alert('Sync lỗi: ' + e.message);
    } finally {
      setSyncing(false);
    }
  }

  function localDateStr(d: Date) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  // Filter rows theo ngày + search
  const filteredRows = useMemo(() => {
    return rows.filter(r => {
      if (dateFilter) {
        if (!r.closed_at) return false;
        const ds = localDateStr(new Date(r.closed_at));
        if (ds !== dateFilter) return false;
      }
      if (searchTerm) {
        const q = searchTerm.toLowerCase();
        if (!r.tracking.toLowerCase().includes(q) && !r.to_code.toLowerCase().includes(q)) {
          return false;
        }
      }
      return true;
    });
  }, [rows, dateFilter, searchTerm]);

  const backlogAll = useMemo(() => {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.to_code, (m.get(r.to_code) || 0) + 1);
  return m;
}, [rows]);

  // Group theo TO
  const toGroups: TOGroup[] = useMemo(() => {
  const map = new Map<string, TOGroup>();
  for (const r of filteredRows) {
    if (!map.has(r.to_code)) {
      map.set(r.to_code, {
        to_code: r.to_code,
        group_code: r.group_code,
        closed_at: r.closed_at,
        total: totalMap.get(r.to_code) || 0,   // ← LẤY TỔNG THẬT
        backlogCount: 0,
        items: [],
        necessary: 'NA',
      });
    }
    const g = map.get(r.to_code)!;
    g.backlogCount += 1;
    g.items.push(r);
  }
    // Vòng lặp mới: tính Necessary theo số đơn tồn thật của cả TO
  for (const g of map.values()) {
    const all = backlogAll.get(g.to_code) ?? g.backlogCount;
    g.necessary = getNecessary(all, g.total);
  }
  return Array.from(map.values()).sort((a, b) => {
  if (a.closed_at && b.closed_at) {
    const diff = new Date(a.closed_at).getTime() - new Date(b.closed_at).getTime();
    if (diff !== 0) return diff;
    return a.to_code.localeCompare(b.to_code);
  }
  if (a.closed_at) return -1;
  if (b.closed_at) return 1;
  return a.to_code.localeCompare(b.to_code);
});
}, [filteredRows, totalMap, backlogAll]);

  const uniqueTOCount = toGroups.length;

  function exportCSV() {
    if (filteredRows.length === 0) {
      alert('Không có đơn backlog để export');
      return;
    }
    const headers = ['STT', 'Tracking', 'TO', 'Group', 'Trạng thái WMS', 'Scan lúc', 'Đóng TO lúc'];
    const dataRows = filteredRows.map((r, i) => [
      i + 1, r.tracking, r.to_code, r.group_code,
      r.wms_status || '',
      r.scanned_at ? new Date(r.scanned_at).toLocaleString('vi-VN') : '',
      r.closed_at ? new Date(r.closed_at).toLocaleString('vi-VN') : '',
    ]);
    const csv = [headers, ...dataRows]
      .map(row => row.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const dateSuffix = dateFilter || new Date().toISOString().slice(0, 10);
    a.download = `backlog-${dateSuffix}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function getStatusColor(status: string | null) {
    if (!status) return { bg: '#f1f5f9', color: '#64748b' };
    const s = status.toLowerCase();
    if (s.includes('arrived')) return { bg: '#dcfce7', color: '#166534' };
    if (s.includes('checking')) return { bg: '#fef3c7', color: '#92400e' };
    if (s.includes('cancel')) return { bg: '#fee2e2', color: '#991b1b' };
    return { bg: '#e0e7ff', color: '#3730a3' };
  }

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>Backlog TO</h1>

      {/* Filter bar */}
      <div style={{ display: 'flex', gap: 12, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        <div>
          <label style={{ display: 'block', fontSize: 12, color: '#555', marginBottom: 4 }}>Ngày đóng TO</label>
          <input
            type="date"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value)}
            style={{ padding: '8px 12px', fontSize: 14, border: '1px solid #ccc', borderRadius: 8 }}
          />
        </div>
        <div style={{ alignSelf: 'flex-end' }}>
          <button onClick={() => setDateFilter('')} style={{ padding: '9px 14px', fontSize: 13, fontWeight: 600, background: '#f1f5f9', color: '#475569', border: '1px solid #cbd5e1', borderRadius: 8, cursor: 'pointer' }}>
            Xoá ngày
          </button>
        </div>
        <div style={{ flex: 1, minWidth: 200 }}>
          <label style={{ display: 'block', fontSize: 12, color: '#555', marginBottom: 4 }}>Tìm kiếm</label>
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Tracking hoặc TO code..."
            style={{ width: '100%', padding: '8px 12px', fontSize: 14, border: '1px solid #ccc', borderRadius: 8, boxSizing: 'border-box' }}
          />
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', alignSelf: 'flex-end' }}>
          {lastSync && <span style={{ fontSize: 13, color: '#666' }}>Sync: {lastSync}</span>}
          <button onClick={handleSync} disabled={syncing} style={{ padding: '9px 16px', fontWeight: 600, borderRadius: 8, border: 'none', cursor: syncing ? 'not-allowed' : 'pointer', background: syncing ? '#94a3b8' : '#7c3aed', color: '#fff', fontSize: 14 }}>
            {syncing ? 'Đang sync...' : '⟳ Sync Pending'}
          </button>
          <button onClick={() => load(true)} disabled={loading} style={{ padding: '9px 16px', fontWeight: 600, borderRadius: 8, border: 'none', cursor: 'pointer', background: '#f1f5f9', color: '#333', fontSize: 14 }}>
            ↻ Tải lại
          </button>
        </div>
      </div>

      {/* Stats cards — clickable để chuyển view */}
      <div style={{ display: 'flex', gap: 16, marginBottom: 20, flexWrap: 'wrap' }}>
        <button
          onClick={() => setViewMode('TRACKING')}
          style={{
            background: viewMode === 'TRACKING' ? '#fee2e2' : '#fff',
            border: viewMode === 'TRACKING' ? '2px solid #dc2626' : '1px solid #e2e8f0',
            borderRadius: 10, padding: '12px 20px', cursor: 'pointer', textAlign: 'left',
            transition: 'all .15s',
          }}
        >
          <div style={{ fontSize: 12, color: '#64748b', fontWeight: 600 }}>Tổng đơn backlog</div>
          <div style={{ fontSize: 24, fontWeight: 800, color: '#dc2626' }}>{filteredRows.length}</div>
        </button>
        <button
          onClick={() => setViewMode('TO')}
          style={{
            background: viewMode === 'TO' ? '#ffedd5' : '#fff',
            border: viewMode === 'TO' ? '2px solid #ea580c' : '1px solid #e2e8f0',
            borderRadius: 10, padding: '12px 20px', cursor: 'pointer', textAlign: 'left',
            transition: 'all .15s',
          }}
        >
          <div style={{ fontSize: 12, color: '#64748b', fontWeight: 600 }}>TO bị ảnh hưởng</div>
          <div style={{ fontSize: 24, fontWeight: 800, color: '#ea580c' }}>{uniqueTOCount}</div>
        </button>
      </div>

      {/* View content */}
      {loading ? <p>Đang tải...</p> : viewMode === 'TRACKING' ? (
        /* ===== VIEW 1: TỔNG ĐƠN — bảng phẳng ===== */
        <>
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
            <button onClick={exportCSV} disabled={filteredRows.length === 0} style={{ padding: '9px 16px', fontWeight: 600, borderRadius: 8, border: 'none', cursor: filteredRows.length > 0 ? 'pointer' : 'not-allowed', background: filteredRows.length > 0 ? '#16a34a' : '#94a3b8', color: '#fff', fontSize: 14 }}>
              ⬇ Export CSV
            </button>
          </div>
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', overflow: 'hidden' }}>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <thead>
                  <tr style={{ background: '#f8fafc', textAlign: 'left' }}>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>#</th>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Tracking</th>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>TO</th>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Group</th>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Trạng thái WMS</th>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Scan lúc</th>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Đóng TO lúc</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length === 0 && (
                    <tr>
                      <td colSpan={7} style={{ padding: 32, textAlign: 'center', color: '#666' }}>
                        {rows.length === 0 ? 'Chưa có dữ liệu — bấm Sync Pending' : 'Không có đơn backlog khớp filter'}
                      </td>
                    </tr>
                  )}
                  {filteredRows.map((r, idx) => {
                    const statusColor = getStatusColor(r.wms_status);
                    return (
                      <tr key={`${r.to_code}-${r.tracking}-${idx}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                        <td style={{ padding: 12, color: '#94a3b8' }}>{idx + 1}</td>
                        <td style={{ padding: 12, fontFamily: 'monospace', fontWeight: 700 }}>{r.tracking}</td>
                        <td style={{ padding: 12 }}>
                          <Link href={`/to/${encodeURIComponent(r.to_code)}`} style={{ color: '#2563eb', textDecoration: 'none', fontFamily: 'monospace', fontWeight: 600 }}>
                            {r.to_code}
                          </Link>
                        </td>
                        <td style={{ padding: 12 }}>{r.group_code}</td>
                        <td style={{ padding: 12 }}>
                          <span style={{ padding: '3px 10px', borderRadius: 6, fontSize: 12, fontWeight: 700, background: statusColor.bg, color: statusColor.color }}>
                            {r.wms_status || '—'}
                          </span>
                        </td>
                        <td style={{ padding: 12, color: '#475569' }}>
                          {r.scanned_at ? new Date(r.scanned_at).toLocaleString('vi-VN') : '—'}
                        </td>
                        <td style={{ padding: 12, color: '#475569' }}>
                          {r.closed_at ? new Date(r.closed_at).toLocaleString('vi-VN') : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
          <p style={{ color: '#666', fontSize: 13, marginTop: 12 }}>
            Hiển thị: <b>{filteredRows.length}</b> / <b>{rows.length}</b> đơn backlog
            {dateFilter && ` (ngày đóng: ${dateFilter})`}
          </p>
        </>
      ) : (
        /* ===== VIEW 2: TO BỊ ẢNH HƯỞNG — bảng theo TO ===== */
        <>
          <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', overflow: 'hidden' }}>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
                <thead>
                  <tr style={{ background: '#f8fafc', textAlign: 'left' }}>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>TO</th>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Tồn đọng</th>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Necessary</th>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>TO đóng lúc</th>
                    <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Chi tiết</th>
                  </tr>
                </thead>
                <tbody>
                  {toGroups.length === 0 && (
                    <tr>
                      <td colSpan={5} style={{ padding: 32, textAlign: 'center', color: '#666' }}>
                        {rows.length === 0 ? 'Chưa có dữ liệu — bấm Sync Pending' : 'Không có TO nào khớp filter'}
                      </td>
                    </tr>
                  )}
                  {toGroups.map(g => {
                    const isExpanded = expandedTO === g.to_code;
                    const nec = NECESSARY_STYLE[g.necessary];
                    return (
                      <Fragment key={g.to_code}>
                        <tr style={{ borderBottom: isExpanded ? 'none' : '1px solid #f1f5f9' }}>
  {/* Cột 1: TO */}
  <td style={{ padding: 12 }}>
    <Link href={`/to/${encodeURIComponent(g.to_code)}`} style={{ color: '#2563eb', textDecoration: 'none', fontFamily: 'monospace', fontWeight: 700 }}>
      {g.to_code}
    </Link>
    <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>Group {g.group_code}</div>
  </td>

  {/* Cột 2: Tồn đọng */}
  <td style={{ padding: 12 }}>
    <button
      onClick={() => setExpandedTO(isExpanded ? null : g.to_code)}
      style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, textAlign: 'left' }}
    >
      <span style={{ fontSize: 16, fontWeight: 800, color: '#dc2626' }}>
        {g.backlogCount}
      </span>
      <span style={{ fontSize: 16, fontWeight: 700, color: '#94a3b8' }}>
        /{g.total || '—'}
      </span>
      <div style={{ fontSize: 11, color: '#64748b', marginTop: 2, textDecoration: 'underline' }}>
        {g.backlogCount} tồn / {g.total || '—'} đơn
      </div>
    </button>
  </td>
  {/* Cột Necessary */}
<td style={{ padding: 12 }}>
  <span style={{ padding: '3px 10px', borderRadius: 6, fontSize: 12, fontWeight: 700, background: nec.bg, color: nec.color }}>
    {nec.label}
  </span>
</td>

  {/* Cột 3: TO đóng lúc  ← Ô BỊ THIẾU, đã thêm */}
  <td style={{ padding: 12, color: '#475569' }}>
    {g.closed_at ? new Date(g.closed_at).toLocaleString('vi-VN') : '—'}
  </td>

  {/* Cột 4: Chi tiết */}
  <td style={{ padding: 12 }}>
    <button
      onClick={() => setExpandedTO(isExpanded ? null : g.to_code)}
      style={{ padding: '5px 12px', fontSize: 12, fontWeight: 600, background: '#f1f5f9', color: '#333', border: '1px solid #cbd5e1', borderRadius: 6, cursor: 'pointer' }}
    >
      {isExpanded ? 'Thu gọn' : 'Chi tiết'}
    </button>
  </td>
</tr>
                        {isExpanded && (
                          <tr>
                            <td colSpan={5} style={{ padding: '0 12px 12px 12px', borderBottom: '1px solid #f1f5f9' }}>
                              <div style={{ background: '#fef3c7', borderRadius: 8, padding: 12, borderLeft: '4px solid #f59e0b' }}>
                                <div style={{ fontSize: 13, fontWeight: 700, color: '#92400e', marginBottom: 8 }}>
                                  ⚠️ {g.backlogCount} đơn tồn đọng:
                                </div>
                                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                                  <thead>
                                    <tr style={{ textAlign: 'left', color: '#78350f' }}>
                                      <th style={{ padding: '6px 8px', fontWeight: 700 }}>#</th>
                                      <th style={{ padding: '6px 8px', fontWeight: 700 }}>Tracking</th>
                                      <th style={{ padding: '6px 8px', fontWeight: 700 }}>Trạng thái WMS</th>
                                      <th style={{ padding: '6px 8px', fontWeight: 700 }}>Scan lúc</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {g.items.map((m, i) => {
                                      const statusColor = getStatusColor(m.wms_status);
                                      return (
                                        <tr key={m.tracking} style={{ background: '#fff', borderTop: '1px solid #fde68a' }}>
                                          <td style={{ padding: '6px 8px', color: '#78350f' }}>{i + 1}</td>
                                          <td style={{ padding: '6px 8px', fontFamily: 'monospace', fontWeight: 700 }}>{m.tracking}</td>
                                          <td style={{ padding: '6px 8px' }}>
                                            <span style={{ padding: '2px 8px', borderRadius: 4, fontSize: 11, fontWeight: 600, background: statusColor.bg, color: statusColor.color }}>
                                              {m.wms_status || '—'}
                                            </span>
                                          </td>
                                          <td style={{ padding: '6px 8px', color: '#475569' }}>
                                            {m.scanned_at ? new Date(m.scanned_at).toLocaleString('vi-VN') : '—'}
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
          <p style={{ color: '#666', fontSize: 13, marginTop: 12 }}>
            <b>{toGroups.length}</b> TO bị ảnh hưởng
            {dateFilter && ` (ngày đóng: ${dateFilter})`}
          </p>
        </>
      )}
    </div>
  );
}
