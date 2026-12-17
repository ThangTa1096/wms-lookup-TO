import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { fetchCSV, parseTrackingCSV, mergeRows } from '@/lib/syncCsv';

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } }
);

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET() {
  try {
    const historyUrl = process.env.HISTORY_CSV_URL;   // sheet Lịch sử (Archive)
    const analyzeUrl = process.env.ANALYZE_CSV_URL;   // sheet AnalyzeRR
    if (!historyUrl) throw new Error('Thiếu env HISTORY_CSV_URL');
    if (!analyzeUrl) throw new Error('Thiếu env ANALYZE_CSV_URL');

    const [historyCSV, analyzeCSV] = await Promise.all([
      fetchCSV(historyUrl),
      fetchCSV(analyzeUrl),
    ]);

    const historyRows = parseTrackingCSV(historyCSV);
    const analyzeRows = parseTrackingCSV(analyzeCSV);
    const syncedAt = new Date().toISOString();

    // Archive trước, AnalyzeRR sau (ghi đè nếu trùng)
    const uniqueRows = mergeRows(historyRows, analyzeRows).map(r => ({ ...r, synced_at: syncedAt }));

    const { data: inserted, error: rpcErr } = await supabaseAdmin.rpc('replace_done_orders', {
      p_rows: uniqueRows,
      p_table: 'done_orders_history',
    });
    if (rpcErr) throw new Error('RPC lỗi: ' + rpcErr.message);

    return NextResponse.json({
      ok: true,
      count: inserted,
      fromArchive: historyRows.length,
      fromAnalyze: analyzeRows.length,
      dupRemoved: historyRows.length + analyzeRows.length - uniqueRows.length,
      syncedAt,
    });
  } catch (e: any) {
    console.error('[sync-done-history]', e);
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 500 });
  }
}
