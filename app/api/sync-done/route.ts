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
    const analyzeUrl = process.env.ANALYZE_CSV_URL;
    if (!analyzeUrl) throw new Error('Thiếu env ANALYZE_CSV_URL');

    const analyzeRows = parseTrackingCSV(await fetchCSV(analyzeUrl));
    const syncedAt = new Date().toISOString();

    const uniqueRows = mergeRows(analyzeRows).map(r => ({ ...r, synced_at: syncedAt }));

    const { data: inserted, error: rpcErr } = await supabaseAdmin.rpc('replace_done_orders', {
      p_rows: uniqueRows,
      p_table: 'done_orders',
    });
    if (rpcErr) throw new Error('RPC lỗi: ' + rpcErr.message);

    return NextResponse.json({
      ok: true,
      count: inserted,               // số dòng thực tế trong DB sau sync
      csvRows: analyzeRows.length,
      dupRemoved: analyzeRows.length - uniqueRows.length,
      syncedAt,
    });
  } catch (e: any) {
    console.error('[sync-done]', e);
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 500 });
  }
}
