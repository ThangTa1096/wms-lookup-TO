'use client';

import { useEffect, useState, useMemo, Fragment } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
const CACHE_KEY = 'backlog_cache_v1';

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
  state: 'READY' | 'BREAK';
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

async function fetchAllDoneHistory() {
  const PAGE_SIZE = 1000;
  let allRows: { tracking: string; operator: string | null }[] = [];
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from('done_orders_history')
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

function localDateStr(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export default function BacklogPage() {
  const [itemsD0, setItemsD0] = useState<TOItem[]>([]);
  const [itemsHistory, setItemsHistory] = useState<TOItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'ALL' | 'BREAK' | 'READY'>('BREAK');
  const [dateFilter, setDateFilter] = useState<string>('');
  const [sourceTab, setSourceTab] = useState<'D0' | 'HISTORY'>('D0');
  const [syncingD0, setSyncingD0] = useState(false);
  const [syncingHistory, setSyncingHistory] = useState(false);
  const [lastSyncD0, setLastSyncD0] = useState<string | null>(null);
  const [lastSyncHistory, setLastSyncHistory] = useState<string | null>(null);
  const [expandedTO, setExpandedTO] = useState<string | null>(null);

  async function load(forceRefresh = false, overrides?: { lastSyncD0?: string; lastSyncHistory?: string }) {
  setLoading(true);
  try {
    // Đọc cache nếu không force refresh
    if (!forceRefresh) {
      try {
        const cached = sessionStorage.getItem(CACHE_KEY);
        if (cached) {
          const parsed = JSON.parse(cached);
          const age = Date.now() - (parsed.ts || 0);
          if (age < 5 * 60 * 1000) { // cache < 5 phút
            setItemsD0(parsed.itemsD0 || []);
            setItemsHistory(parsed.itemsHistory || []);
            if (parsed.lastSyncD0) setLastSyncD0(parsed.lastSyncD0);
            if (parsed.lastSyncHistory) setLastSyncHistory(parsed.lastSyncHistory);
            setLoading(false);
            return;
          }
        }
      } catch (e) {
        console.error('[cache read]', e);
      }
    }

    // Lấy doneSet cho D0 và History (load song song)
    const [doneListD0, doneListHistory] = await Promise.all([
      fetchAllDone(),
      fetchAllDoneHistory(),
    ]);

    const doneMapD0 = new Map<string, string | null>();
    for (const d of doneListD0) doneMapD0.set(d.tracking, d.operator);
    const doneSetD0 = new Set(doneMapD0.keys());

    const doneMapHistory = new Map<string, string | null>();
    for (const d of doneListHistory) doneMapHistory.set(d.tracking, d.operator);
    const doneSetHistory = new Set(doneMapHistory.keys());

    const allDoneTrackings = Array.from(new Set([...doneSetD0, ...doneSetHistory]));

    if (allDoneTrackings.length === 0) {
      setItemsD0([]);
      setItemsHistory([]);
      // Lưu cache rỗng để không load lại
      try {
        sessionStorage.setItem(CACHE_KEY, JSON.stringify({
          itemsD0: [], itemsHistory: [],
          lastSyncD0: overrides?.lastSyncD0 ?? lastSyncD0,
          lastSyncHistory: overrides?.lastSyncHistory ?? lastSyncHistory,
          ts: Date.now(),
        }));
      } catch {}
      setLoading(false);
      return;
    }

    // Tìm TO từ scan_logs
    const toCodesSet = new Set<string>();
    for (let i = 0; i < allDoneTrackings.length; i += 500) {
      const batch = allDoneTrackings.slice(i, i + 500);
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
      setItemsD0([]);
      setItemsHistory([]);
      try {
        sessionStorage.setItem(CACHE_KEY, JSON.stringify({
          itemsD0: [], itemsHistory: [],
          lastSyncD0: overrides?.lastSyncD0 ?? lastSyncD0,
          lastSyncHistory: overrides?.lastSyncHistory ?? lastSyncHistory,
          ts: Date.now(),
        }));
      } catch {}
      setLoading(false);
      return;
    }

    // Lấy thông tin TO — CHỈ LẤY TO ĐÃ ĐÓNG (status CLOSED)
    const { data: tos, error: toErr } = await supabase
      .from('transfer_orders')
      .select('to_code, group_code, status, closed_at')
      .in('to_code', toCodes)
      .eq('status', 'CLOSED')
      .order('closed_at', { ascending: false, nullsFirst: false });
    if (toErr) throw toErr;

    // Lấy tất cả scan_logs của các TO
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

    // Phân loại TO: hôm nay vs ngày cũ
    const todayStr = localDateStr(new Date());
    const resultD0: TOItem[] = [];
    const resultHistory: TOItem[] = [];

    for (const to of tos || []) {
      const allScans = trackingsByTO[to.to_code] || [];
      const uniqueMap = new Map<string, MissingItem>();
      for (const s of allScans) {
        if (!uniqueMap.has(s.tracking)) uniqueMap.set(s.tracking, s);
      }
      const uniqueTrackings = Array.from(uniqueMap.values());

      const isToday = to.closed_at && localDateStr(new Date(to.closed_at)) === todayStr;
      const doneSet = isToday ? doneSetD0 : doneSetHistory;
      const doneMap = isToday ? doneMapD0 : doneMapHistory;

      const done = uniqueTrackings.filter(t => doneSet.has(t.tracking));
      const missing = uniqueTrackings.filter(t => !doneSet.has(t.tracking));
      if (missing.length === 0) continue;

      const state: 'READY' | 'BREAK' = done.length === 0 ? 'READY' : 'BREAK';

      const opsSet = new Set<string>();
      for (const d of done) {
        const op = doneMap.get(d.tracking);
        if (op) opsSet.add(op);
      }

      const item: TOItem = {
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

      if (isToday) resultD0.push(item);
      else resultHistory.push(item);
    }

    const sorter = (a: TOItem, b: TOItem) => {
      if (a.closed_at && b.closed_at) return new Date(b.closed_at).getTime() - new Date(a.closed_at).getTime();
      if (a.closed_at) return -1;
      if (b.closed_at) return 1;
      return a.to_code.localeCompare(b.to_code);
    };
    resultD0.sort(sorter);
    resultHistory.sort(sorter);

    setItemsD0(resultD0);
    setItemsHistory(resultHistory);

    // Lưu cache
    try {
      sessionStorage.setItem(CACHE_KEY, JSON.stringify({
        itemsD0: resultD0,
        itemsHistory: resultHistory,
        lastSyncD0: overrides?.lastSyncD0 ?? lastSyncD0,
        lastSyncHistory: overrides?.lastSyncHistory ?? lastSyncHistory,
        ts: Date.now(),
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

  async function handleSyncD0() {
  setSyncingD0(true);
  try {
    const res = await fetch('/api/sync-done');
    const data = await res.json();
    if (data.ok) {
      const syncTime = `${data.count} đơn · ${new Date().toLocaleString('vi-VN')}`;
      setLastSyncD0(syncTime);
      await load(true, { lastSyncD0: syncTime });
    } else {
      alert('Sync D0 lỗi: ' + data.error);
    }
  } catch (e: any) {
    alert('Sync D0 lỗi: ' + e.message);
  } finally {
    setSyncingD0(false);
  }
}

  async function handleSyncHistory() {
  setSyncingHistory(true);
  try {
    const res = await fetch('/api/sync-done-history');
    const data = await res.json();
    if (data.ok) {
      const syncTime = `${data.count} đơn (lịch sử: ${data.fromHistory}, D0: ${data.fromD0}) · ${new Date().toLocaleString('vi-VN')}`;
      setLastSyncHistory(syncTime);
      await load(true, { lastSyncHistory: syncTime });
    } else {
      alert('Sync lịch sử lỗi: ' + data.error);
    }
  } catch (e: any) {
    alert('Sync lịch sử lỗi: ' + e.message);
  } finally {
    setSyncingHistory(false);
  }
}
  // Nguồn dữ liệu theo tab
  const sourceItems = sourceTab === 'D0' ? itemsD0 : itemsHistory;

  // Filter ngày (chỉ áp cho tab HISTORY)
  const filteredItems = useMemo(() => {
    return sourceItems.filter(it => {
      if (filter !== 'ALL' && it.state !== filter) return false;
      if (sourceTab === 'HISTORY' && dateFilter) {
        if (!it.closed_at) return false;
        const ds = localDateStr(new Date(it.closed_at));
        if (ds !== dateFilter) return false;
      }
      return true;
    });
  }, [sourceItems, filter, dateFilter, sourceTab]);

  const counts = useMemo(() => {
    const base = sourceItems.filter(it => {
      if (sourceTab === 'HISTORY' && dateFilter) {
        if (!it.closed_at) return false;
        const ds = localDateStr(new Date(it.closed_at));
        if (ds !== dateFilter) return false;
      }
      return true;
    });
    return {
      ALL: base.length,
      BREAK: base.filter(i => i.state === 'BREAK').length,
      READY: base.filter(i => i.state === 'READY').length,
    };
  }, [sourceItems, dateFilter, sourceTab]);

  // Danh sách tracking backlog phẳng (cho tab Tracking + export)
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
    const dateSuffix = (sourceTab === 'HISTORY' && dateFilter) ? dateFilter : new Date().toISOString().slice(0, 10);
    a.download = `backlog-${sourceTab === 'D0' ? 'D0' : 'history'}-${dateSuffix}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div>
      <h1 style={{ marginTop: 0 }}>Đối chiếu TO</h1>

      {/* Source tabs */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 16, background: '#f1f5f9', borderRadius: 10, padding: 4, width: 'fit-content' }}>
        <button
          onClick={() => { setSourceTab('D0'); setDateFilter(''); }}
          style={{
            padding: '8px 20px', fontSize: 14, fontWeight: 700, border: 'none', borderRadius: 8, cursor: 'pointer',
            background: sourceTab === 'D0' ? '#fff' : 'transparent',
            color: sourceTab === 'D0' ? '#1e293b' : '#64748b',
            boxShadow: sourceTab === 'D0' ? '0 1px 4px rgba(0,0,0,.1)' : 'none',
          }}
        >
          Hôm nay (D0) · {itemsD0.length}
        </button>
        <button
          onClick={() => setSourceTab('HISTORY')}
          style={{
            padding: '8px 20px', fontSize: 14, fontWeight: 700, border: 'none', borderRadius: 8, cursor: 'pointer',
            background: sourceTab === 'HISTORY' ? '#fff' : 'transparent',
            color: sourceTab === 'HISTORY' ? '#1e293b' : '#64748b',
            boxShadow: sourceTab === 'HISTORY' ? '0 1px 4px rgba(0,0,0,.1)' : 'none',
          }}
        >
          Ngày cũ · {itemsHistory.length}
        </button>
      </div>

      {/* Filter bar */}
      <div style={{ display: 'flex', gap: 12, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        {sourceTab === 'HISTORY' && (
          <>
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
          </>
        )}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', alignSelf: 'flex-end' }}>
          {sourceTab === 'D0' && lastSyncD0 && <span style={{ fontSize: 13, color: '#666' }}>Sync D0: {lastSyncD0}</span>}
          {sourceTab === 'HISTORY' && lastSyncHistory && <span style={{ fontSize: 13, color: '#666' }}>Sync lịch sử: {lastSyncHistory}</span>}
          {sourceTab === 'D0' ? (
            <button onClick={handleSyncD0} disabled={syncingD0} style={{ padding: '9px 16px', fontWeight: 600, borderRadius: 8, border: 'none', cursor: syncingD0 ? 'not-allowed' : 'pointer', background: syncingD0 ? '#94a3b8' : '#7c3aed', color: '#fff', fontSize: 14 }}>
              {syncingD0 ? 'Đang sync...' : '⟳ Sync D0'}
            </button>
          ) : (
            <button onClick={handleSyncHistory} disabled={syncingHistory} style={{ padding: '9px 16px', fontWeight: 600, borderRadius: 8, border: 'none', cursor: syncingHistory ? 'not-allowed' : 'pointer', background: syncingHistory ? '#94a3b8' : '#7c3aed', color: '#fff', fontSize: 14 }}>
              {syncingHistory ? 'Đang sync...' : '⟳ Sync lịch sử + D0'}
            </button>
          )}
          <button onClick={() => load(true)} disabled={loading} style={{ padding: '9px 16px', fontWeight: 600, borderRadius: 8, border: 'none', cursor: 'pointer', background: '#f1f5f9', color: '#333', fontSize: 14 }}>
            ↻ Tải lại
          </button>
        </div>
      </div>

      {/* View mode tabs + Export */}
      <div style={{ display: 'flex', gap: 12, marginBottom: 16, alignItems: 'center', flexWrap: 'wrap' }}>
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

      {/* Status filter buttons — chỉ BREAK và READY */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 20, flexWrap: 'wrap' }}>
        <button onClick={() => setFilter('BREAK')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'BREAK' ? '#ea580c' : '#f1f5f9', color: filter === 'BREAK' ? '#fff' : '#333', fontSize: 14 }}>
          Break ({counts.BREAK})
        </button>
        <button onClick={() => setFilter('READY')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'READY' ? '#2563eb' : '#f1f5f9', color: filter === 'READY' ? '#fff' : '#333', fontSize: 14 }}>
          Ready ({counts.READY})
        </button>
        <button onClick={() => setFilter('ALL')} style={{ padding: '8px 16px', fontWeight: 700, borderRadius: 8, border: 'none', cursor: 'pointer', background: filter === 'ALL' ? '#475569' : '#f1f5f9', color: filter === 'ALL' ? '#fff' : '#333', fontSize: 14 }}>
          Tất cả ({counts.ALL})
        </button>
      </div>

      {/* Table */}
      {loading ? <p>Đang tải...</p> : (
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
                            background: it.state === 'BREAK' ? '#fed7aa' : '#dbeafe',
                            color: it.state === 'BREAK' ? '#9a3412' : '#1e40af',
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
      )}

      <p style={{ color: '#666', fontSize: 13, marginTop: 12 }}>
        Tổng: <b>{filteredItems.length}</b> TO
        {sourceTab === 'HISTORY' && dateFilter && ` (ngày đóng: ${dateFilter})`}
      </p>
    </div>
  );
}
