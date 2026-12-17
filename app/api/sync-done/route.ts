import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } }
);

export const dynamic = 'force-dynamic';

function parseCSV(csv: string) {
  if (csv.startsWith('ERROR')) throw new Error('Apps Script báo lỗi: ' + csv.substring(0, 200));
  const lines = csv.replace(/\r/g, '').trim().split('\n');
  if (lines.length < 2) return [];

  const headers = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/"/g, ''));
  const idxTracking = headers.findIndex(h => h.includes('tracking'));
  const idxOperator = headers.findIndex(h => h.includes('operator'));
  if (idxTracking < 0) throw new Error('Header CSV thiếu cột Tracking: ' + headers.join(' | '));

  return lines.slice(1).map(line => {
    const c = line.split(',');
    return {
      tracking: (c[idxTracking] || '').trim().replace(/^"|"$/g, '').toUpperCase(),
      operator: idxOperator >= 0 ? (c[idxOperator] || '').trim().replace(/^"|"$/g, '') : null,
    };
  }).filter(r => r.tracking);
}

async function fetchCSV(url: string) {
  const res = await fetch(url, { cache: 'no-store', redirect: 'follow' });
  if (!res.ok) throw new Error('Fetch CSV failed: HTTP ' + res.status);
  return await res.text();
}

export async function GET() {
  try {
    const historyUrl = process.env.HISTORY_CSV_URL;
    const analyzeUrl = process.env.ANALYZE_CSV_URL;
    if (!historyUrl) throw new Error('Thiếu env HISTORY_CSV_URL');
    if (!analyzeUrl) throw new Error('Thiếu env ANALYZE_CSV_URL');

    const [historyCSV, analyzeCSV] = await Promise.all([
      fetchCSV(historyUrl),
      fetchCSV(analyzeUrl),
    ]);

    const historyRows = parseCSV(historyCSV);
    const analyzeRows = parseCSV(analyzeCSV);

    // Gộp: sheet lịch sử trước, sheet D0 sau (D0 ghi đè nếu trùng)
    const merged = new Map<string, { tracking: string; operator: string | null }>();
    for (const r of historyRows) merged.set(r.tracking, r);
    for (const r of analyzeRows) merged.set(r.tracking, r);

    const uniqueRows = Array.from(merged.values()).map(r => ({
      ...r,
      synced_at: new Date().toISOString(),
    }));

    const { error: delErr } = await supabaseAdmin
      .from('done_orders_history')
      .delete()
      .neq('tracking', '___none___');
    if (delErr) throw new Error('Xoá lỗi: ' + delErr.message);

    for (let i = 0; i < uniqueRows.length; i += 500) {
      const batch = uniqueRows.slice(i, i + 500);
      const { error } = await supabaseAdmin.from('done_orders_history').insert(batch);
      if (error) throw new Error('Insert lỗi: ' + error.message);
    }

    return NextResponse.json({
      ok: true,
      count: uniqueRows.length,
      fromHistory: historyRows.length,
      fromD0: analyzeRows.length,
      dedupe: historyRows.length + analyzeRows.length - uniqueRows.length,
      syncedAt: new Date().toISOString(),
    });
  } catch (e: any) {
    console.error('[sync-done-history]', e);
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 500 });
  }
}
