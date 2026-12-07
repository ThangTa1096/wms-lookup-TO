'use client';

import { useEffect, useState, useMemo, Fragment } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';

type MissingItem = {
  tracking: string;
  scanned_at: string | null;
  wms_status: string | null;
};

type TOItem = {
  to_code: string;
  group_code: string;
  status: string;
  closed_at: string | null;
  total: number;
  done: number;
  missing: MissingItem[];
  operators: string[];
  state: 'READY' | 'BREAK' | 'FINISHED';
};

async function fetchAllDone() {
  const PAGE_SIZE = 1000;
  let allRows: { tracking: string; operator: string | null }[] = [];
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from('done_orders')
      .select('tracking, operator')
      .order('tracking', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    allRows = allRows.concat(data);
    if (data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return allRows;
}

export default function BacklogPage() {
  const [items, setItems] = useState<TOItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'ALL' | 'BREAK' | 'READY' | 'FINISHED'>('BREAK');
  const [dateFilter, setDateFilter] = useState<string>('');
  const [viewMode, setViewMode] = useState<'TO' | 'TRACKING'>('TO');
  const [syncing, setSyncing] = useState(false);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [expandedTO, setExpandedTO] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    try {
      const doneList = await fetchAllDone();
      const doneMap = new Map<string, string | null>();
      for (const d of doneList) doneMap.set(d.tracking, d.operator);
      const doneSet = new Set(doneMap.keys());
      const doneTrackings = Array.from(doneSet);

      if (doneTrackings.length === 0) {
        setItems([]);
        setLoading(false);
        return;
      }

      // Tìm TO từ scan_logs theo doneTrackings
      const toCodesSet = new Set<string>();
      for (let i = 0; i < doneTrackings.length; i += 500) {
        const batch = doneTrackings.slice(i, i + 500);
        const { data: scans, error: scanErr } = await supabase
          .from('scan_logs')
          .select('tracking, to_code')
          .in('tracking', batch)
          .not('to_code', 'is', null);
        if (scanErr) throw scanErr;
        for (const s of scans || []) {
          if (s.to_code) toCodesSet.add(s.to_code);
        }
      }

      const toCodes = Array.from(toCodesSet);
      if (toCodes.length === 0) {
        setItems([]);
        setLoading(false);
        return;
      }

      // Lấy thông tin TO
      const { data: tos, error: toErr } = await supabase
        .from('transfer_orders')
        .select('to_code, group_code, status, closed_at')
        .in('to_code', toCodes)
        .order('closed_at', { ascending: false, nullsFirst: false });
      if (toErr) throw toErr;

      // Lấy TẤT CẢ scan_logs của các TO (batch 10 để không vượt 1000 dòng)
      const trackingsByTO: Record<string, { tracking: string; scanned_at: string | null; wms_status: string | null }[]> = {};
      for (let i = 0; i < toCodes.length; i += 10) {
        const batch = toCodes.slice(i, i + 10);
        const { data: scans, error: scanErr } = await supabase
          .from('scan_logs')
          .select('tracking, to_code, scanned_at, wms_status')
          .in('to_code', batch)
          .order('scanned_at', { ascending: true });
        if (scanErr) throw scanErr;
        for (const s of scans || []) {
          if (!s.to_code) continue;
          if (!trackingsByTO[s.to_code]) trackingsByTO[s.to_code] = [];
          trackingsByTO[s.to_code].push({
            tracking: s.tracking,
            scanned_at: s.scanned_at,
            wms_status: s.wms_status,
          });
        }
      }

      // Tính trạng thái từng TO
      const result: TOItem[] = (tos || []).map(to => {
        const allScans = trackingsByTO[to.to_code] || [];
        // Dedupe theo tracking (giữ lần scan đầu tiên)
        const uniqueMap = new Map<string, MissingItem>();
        for (const s of allScans) {
          if (!uniqueMap.has(s.tracking)) uniqueMap.set(s.tracking, s);
        }
        const uniqueTrackings = Array.from(uniqueMap.values());
        const done = uniqueTrackings.filter(t => doneSet.has(t.tracking));
        const missing = uniqueTrackings.filter(t => !doneSet.has(t.tracking));
        let state: 'READY' | 'BREAK' | 'FINISHED';
        if (done.length === 0) state = 'READY';
        else if (missing.length === 0) state = 'FINISHED';
        else state = 'BREAK';

        // Danh sách operator liên quan đến TO này
        const opsSet = new Set<string>();
        for (const d of done) {
          const op = doneMap.get(d.tracking);
          if (op) opsSet.add(op);
        }

        return {
          to_code: to.to_code,
          group_code: to.group_code,
          status: to.status,
          closed_at: to.closed_at,
          total: uniqueTrackings.length,
          done: done.length,
          missing,
          operators: Array.from(opsSet),
          state,
        };
      });

      // Sort theo closed_at mới nhất
      result.sort((a, b) => {
        if (a.closed_at && b.closed_at) return new Date(b.closed_at).getTime() - new Date(a.closed_at).getTime();
        if (a.closed_at) return -1;
        if (b.closed_at) return 1;
        return a.to_code.localeCompare(b.to_code);
      });

      setItems(result);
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
      const res = await fetch('/api/sync-done');
      const data = await res.json();
      if (data.ok) {
        setLastSync(`${data.count} đơn · ${new Date().toLocaleString('vi-VN')}`);
        await load();
      } else {
        alert('Sync lỗi: ' + data.error);
      }
    } catch (e: any) {
      alert('Sync lỗi: ' + e.message);
    } finally {
      setSyncing(false);
    }
  }

  // Filter theo ngày + trạng thái (áp cho TO)
  const filteredItems = useMemo(() => {
    return items.filter(it => {
      if (filter !== 'ALL' && it.state !== filter) return false;
      if (dateFilter) {
        if (!it.closed_at) return false;
        const c = new Date(it.closed_at);
        const ds = `${c.getFullYear()}-${String(c.getMonth() + 1).padStart(2, '0')}-${String(c.getDate()).padStart(2, '0')}`;
        if (ds !== dateFilter) return false;
      }
      return true;
    });
  }, [items, filter, dateFilter]);

  // Đếm số lượng theo trạng thái (sau filter ngày)
  const counts = useMemo(() => {
    const base = items.filter(it => {
      if (!dateFilter) return true;
      if (!it.closed_at) return false;
      const c = new Date(it.closed_at);
      const ds = `${c.getFullYear()}-${String(c.getMonth() + 1).padStart(2, '0')}-${String(c.getDate()).padStart(2, '0')}`;
      return ds === dateFilter;
    });
    return {
      ALL: base.length,
      BREAK: base.filter(i => i.state === 'BREAK').length,
      READY: base.filter(i => i.state === 'READY').length,
      FINISHED: base.filter(i => i.state === 'FINISHED').length,
    };
  }, [items, dateFilter]);

  // Danh sách tracking backlog phẳng (dùng cho tab TRACKING + export)
  const backlogTrackingRows = useMemo(() => {
    const rows: {
      tracking: string;
      to_code: string;
      group_code: string;
      scanned_at: string | null;
      wms_status: string | null;
      closed_at: string | null;
    }[] = [];
    for (const it of filteredItems) {
      for (const m of it.missing) {
        rows.push({
          tracking: m.tracking,
          to_code: it.to_code,
          group_code: it.group_code,
          scanned_at: m.scanned_at,
          wms_status: m.wms_status,
          closed_at: it.closed_at,
        });
      }
    }
    rows.sort((a, b) => {
      if (a.closed_at && b.closed_at) return new Date(b.closed_at).getTime() - new Date(a.closed_at).getTime();
      if (a.closed_at) return -1;
      if (b.closed_at) return 1;
      return a.to_code.localeCompare(b.to_code);
    });
    return rows;
  }, [filteredItems]);

  function exportBacklogCSV() {
    if (backlogTrackingRows.length === 0) {
      alert('Không có đơn backlog để export');
      return;
    }

    const headers = ['STT', 'Tracking', 'TO', 'Group', 'Scan lúc', 'Trạng thái WMS', 'Đóng TO lúc'];
    const dataRows = backlogTrackingRows.map((r, i) => [
      i + 1,
      r.tracking,
      r.to_code,
      r.group_code,
      r.scanned_at ? new Date(r.scanned_at).toLocaleString('vi-VN') : '',
      r.wms_status || '',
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

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>Đối chiếu TO</h1>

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
          <button
            onClick={() => setDateFilter('')}
            style={{ padding: '9px 14px', fontSize: 13, fontWeight: 600, background: '#f1f5f9', color: '#475569', border: '1px solid #cbd5e1', borderRadius: 8, cursor: 'pointer' }}
          >
            Xoá ngày
          </button>
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', alignSelf: 'flex-end' }}>
          {lastSync && <span style={{ fontSize: 13, color: '#666' }}>Sync cuối: {lastSync}</span>}
          <button onClick={handleSync} disabled={syncing} style={{ padding: '9px 16px', fontWeight: 600, borderRadius: 8, border: 'none', cursor: syncing ? 'not-allowed' : 'pointer', background: syncing ? '#94a3b8' : '#7c3aed', color: '#fff', fontSize: 14 }}>
            {syncing ? 'Đang sync...' : '⟳ Sync AnalyzeRR'}
          </button>
          <button onClick={load} disabled={loading} style={{ padding: '9px 16px', fontWeight: 600, borderRadius: 8, border: 'none', cursor: 'pointer', background: '#f1f5f9', color: '#333', fontSize: 14 }}>
            ↻ Tải lại
          </button>
        </div>
      </div>

      {/* View mode tabs + Export */}
      <div style={{ display: 'flex', gap: 12, marginBottom: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', background: '#f1f5f9', borderRadius: 10, padding: 4 }}>
          <button
            onClick={() => setViewMode('TO')}
            style={{
              padding: '8px 16px', fontSize: 14, fontWeight: 700, border: 'none', borderRadius: 8, cursor: 'pointer',
              background: viewMode === 'TO' ? '#fff' : 'transparent',
              color: viewMode === 'TO' ? '#1e293b' : '#64748b',
              boxShadow: viewMode === 'TO' ? '0 1px 4px rgba(0,0,0,.1)' : 'none',
            }}
          >
            Theo TO ({filteredItems.length})
          </button>
          <button
            onClick={() => setViewMode('TRACKING')}
            style={{
              padding: '8px 16px', fontSize: 14, fontWeight: 700, border: 'none', borderRadius: 8, cursor: 'pointer',
              background: viewMode === 'TRACKING' ? '#fff' : 'transparent',
              color: viewMode === 'TRACKING' ? '#1e293b' : '#64748b',
              boxShadow: viewMode === 'TRACKING' ? '0 1px 4px rgba(0,0,0,.1)' : 'none',
            }}
          >
            Theo Tracking ({backlogTrackingRows.length})
          </button>
        </div>

        <button
          onClick={exportBacklogCSV}
          disabled={backlogTrackingRows.length === 0}
          style={{
            padding: '9px 16px', fontWeight: 600, borderRadius: 8, border: 'none',
            cursor: backlogTrackingRows.length > 0 ? 'pointer' : 'not-allowed',
            background: backlogTrackingRows.length > 0 ? '#16a34a' : '#94a3b8',
            color: '#fff', fontSize: 14,
          }}
        >
          ⬇ Export CSV ({backlogTrackingRows.length})
        </button>
      </div>

      {/* Status filter buttons */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 20, flexWrap: 'wrap' }}>
        <button onClick={() => setFilter('BREAK')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'BREAK' ? '#ea580c' : '#f1f5f9', color: filter === 'BREAK' ? '#fff' : '#333', fontSize: 14 }}>
          Break ({counts.BREAK})
        </button>
        <button onClick={() => setFilter('READY')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'READY' ? '#2563eb' : '#f1f5f9', color: filter === 'READY' ? '#fff' : '#333', fontSize: 14 }}>
          Ready ({counts.READY})
        </button>
        <button onClick={() => setFilter('FINISHED')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'FINISHED' ? '#16a34a' : '#f1f5f9', color: filter === 'FINISHED' ? '#fff' : '#333', fontSize: 14 }}>
          Finished ({counts.FINISHED})
        </button>
        <button onClick={() => setFilter('ALL')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'ALL' ? '#475569' : '#f1f5f9', color: filter === 'ALL' ? '#fff' : '#333', fontSize: 14 }}>
          Tất cả ({counts.ALL})
        </button>
      </div>

      {/* Table */}
      {loading ? <p>Đang tải...</p> : viewMode === 'TO' ? (
        /* ===== TAB THEO TO ===== */
        <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
              <thead>
                <tr style={{ background: '#f8fafc', textAlign: 'left' }}>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>TO</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Backlog</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Operator</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Đóng lúc</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Trạng thái</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}></th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.length === 0 && (
                  <tr>
                    <td colSpan={6} style={{ padding: 32, textAlign: 'center', color: '#666' }}>Không có TO nào</td>
                  </tr>
                )}
                {filteredItems.map(it => {
                  const isExpanded = expandedTO === it.to_code;
                  return (
                    <Fragment key={it.to_code}>
                      <tr style={{ borderBottom: isExpanded ? 'none' : '1px solid #f1f5f9' }}>
                        <td style={{ padding: 12 }}>
                          <Link href={`/to/${encodeURIComponent(it.to_code)}`} style={{ color: '#2563eb', textDecoration: 'none', fontFamily: 'monospace', fontWeight: 700 }}>
                            {it.to_code}
                          </Link>
                          <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>Group {it.group_code} · {it.done}/{it.total} đơn đã làm</div>
                        </td>
                        <td style={{ padding: 12 }}>
                          {it.missing.length === 0 ? (
                            <span style={{ color: '#16a34a', fontWeight: 700 }}>Đủ</span>
                          ) : (
                            <button onClick={() => setExpandedTO(isExpanded ? null : it.to_code)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', fontWeight: 800, fontSize: 14, textDecoration: 'underline', padding: 0 }}>
                              Còn {it.missing.length} đơn chưa làm
                            </button>
                          )}
                        </td>
                        <td style={{ padding: 12, color: it.operators.length ? '#111' : '#94a3b8' }}>
                          {it.operators.length ? it.operators.join(', ') : '—'}
                        </td>
                        <td style={{ padding: 12, color: '#475569' }}>
                          {it.closed_at ? new Date(it.closed_at).toLocaleString('vi-VN') : '—'}
                        </td>
                        <td style={{ padding: 12 }}>
                          <span style={{
                            padding: '3px 10px', borderRadius: 6, fontSize: 12, fontWeight: 700,
                            background: it.state === 'BREAK' ? '#fed7aa' : it.state === 'READY' ? '#dbeafe' : '#dcfce7',
                            color: it.state === 'BREAK' ? '#9a3412' : it.state === 'READY' ? '#1e40af' : '#166534',
                          }}>
                            {it.state}
                          </span>
                        </td>
                        <td style={{ padding: 12 }}>
                          {it.missing.length > 0 && (
                            <button onClick={() => setExpandedTO(isExpanded ? null : it.to_code)} style={{ padding: '5px 12px', fontSize: 12, fontWeight: 600, background: '#f1f5f9', color: '#333', border: '1px solid #cbd5e1', borderRadius: 6, cursor: 'pointer' }}>
                              {isExpanded ? 'Thu gọn' : 'Chi tiết'}
                            </button>
                          )}
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr>
                          <td colSpan={6} style={{ padding: '0 12px 12px 12px', borderBottom: '1px solid #f1f5f9' }}>
                            <div style={{ background: '#fef3c7', borderRadius: 8, padding: 12, borderLeft: '4px solid #f59e0b' }}>
                              <div style={{ fontSize: 13, fontWeight: 700, color: '#92400e', marginBottom: 8 }}>
                                ⚠️ {it.missing.length} đơn chưa làm:
                              </div>
                              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                                <thead>
                                  <tr style={{ textAlign: 'left', color: '#78350f' }}>
                                    <th style={{ padding: '6px 8px', fontWeight: 700 }}>#</th>
                                    <th style={{ padding: '6px 8px', fontWeight: 700 }}>Tracking</th>
                                    <th style={{ padding: '6px 8px', fontWeight: 700 }}>Scan lúc</th>
                                    <th style={{ padding: '6px 8px', fontWeight: 700 }}>Trạng thái WMS</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {it.missing.map((m, i) => (
                                    <tr key={m.tracking} style={{ background: '#fff', borderTop: '1px solid #fde68a' }}>
                                      <td style={{ padding: '6px 8px', color: '#78350f' }}>{i + 1}</td>
                                      <td style={{ padding: '6px 8px', fontFamily: 'monospace', fontWeight: 700 }}>{m.tracking}</td>
                                      <td style={{ padding: '6px 8px', color: '#475569' }}>{m.scanned_at ? new Date(m.scanned_at).toLocaleString('vi-VN') : '—'}</td>
                                      <td style={{ padding: '6px 8px' }}>
                                        <span style={{
                                          padding: '2px 8px', borderRadius: 4, fontSize: 11, fontWeight: 600,
                                          background: m.wms_status === 'SUCCESS' ? '#dcfce7' : m.wms_status === 'ALREADY_ARRIVED' ? '#fef3c7' : '#fee2e2',
                                          color: m.wms_status === 'SUCCESS' ? '#166534' : m.wms_status === 'ALREADY_ARRIVED' ? '#92400e' : '#991b1b',
                                        }}>
                                          {m.wms_status || 'UNKNOWN'}
                                        </span>
                                      </td>
                                    </tr>
                                  ))}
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
      ) : (
        /* ===== TAB THEO TRACKING ===== */
        <div style={{ background: '#fff', borderRadius: 12, border: '1px solid #e2e8f0', overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
              <thead>
                <tr style={{ background: '#f8fafc', textAlign: 'left' }}>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>#</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Tracking</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>TO</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Group</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Scan lúc</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Trạng thái WMS</th>
                  <th style={{ padding: 12, borderBottom: '2px solid #e2e8f0', fontWeight: 700, color: '#475569' }}>Đóng TO lúc</th>
                </tr>
              </thead>
              <tbody>
                {backlogTrackingRows.length === 0 && (
                  <tr>
                    <td colSpan={7} style={{ padding: 32, textAlign: 'center', color: '#666' }}>Không có đơn backlog</td>
                  </tr>
                )}
                {backlogTrackingRows.map((r, idx) => (
                  <tr key={`${r.to_code}-${r.tracking}-${idx}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: 12, color: '#94a3b8' }}>{idx + 1}</td>
                    <td style={{ padding: 12, fontFamily: 'monospace', fontWeight: 700 }}>{r.tracking}</td>
                    <td style={{ padding: 12 }}>
                      <Link href={`/to/${encodeURIComponent(r.to_code)}`} style={{ color: '#2563eb', textDecoration: 'none', fontFamily: 'monospace', fontWeight: 600 }}>
                        {r.to_code}
                      </Link>
                    </td>
                    <td style={{ padding: 12 }}>{r.group_code}</td>
                    <td style={{ padding: 12, color: '#475569' }}>
                      {r.scanned_at ? new Date(r.scanned_at).toLocaleString('vi-VN') : '—'}
                    </td>
                    <td style={{ padding: 12 }}>
                      <span style={{
                        padding: '2px 8px', borderRadius: 4, fontSize: 12, fontWeight: 600,
                        background: r.wms_status === 'SUCCESS' ? '#dcfce7' : r.wms_status === 'ALREADY_ARRIVED' ? '#fef3c7' : '#fee2e2',
                        color: r.wms_status === 'SUCCESS' ? '#166534' : r.wms_status === 'ALREADY_ARRIVED' ? '#92400e' : '#991b1b',
                      }}>
                        {r.wms_status || 'UNKNOWN'}
                      </span>
                    </td>
                    <td style={{ padding: 12, color: '#475569' }}>
                      {r.closed_at ? new Date(r.closed_at).toLocaleString('vi-VN') : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <p style={{ color: '#666', fontSize: 13, marginTop: 12 }}>
        {viewMode === 'TO' ? (
          <>Tổng: <b>{filteredItems.length}</b> TO {dateFilter && `(ngày đóng: ${dateFilter})`}</>
        ) : (
          <>Tổng: <b>{backlogTrackingRows.length}</b> đơn backlog {dateFilter && `(ngày đóng: ${dateFilter})`}</>
        )}
      </p>
    </div>
  );
}
