import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } }
);

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const csvUrl = process.env.ANALYZE_CSV_URL;
    if (!csvUrl) throw new Error('Thiếu env ANALYZE_CSV_URL');

    const res = await fetch(csvUrl, { cache: 'no-store', redirect: 'follow' });
    if (!res.ok) throw new Error('Fetch CSV failed: HTTP ' + res.status);
    const csv = await res.text();

    if (csv.startsWith('ERROR')) throw new Error('Apps Script báo lỗi: ' + csv.substring(0, 200));

    const lines = csv.replace(/\r/g, '').trim().split('\n');
    if (lines.length < 2) {
      return NextResponse.json({ ok: true, count: 0, message: 'CSV rỗng' });
    }

    const headers = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/"/g, ''));
    const idxTracking = headers.findIndex(h => h.includes('tracking'));
    const idxOperator = headers.findIndex(h => h.includes('operator'));

    if (idxTracking < 0) {
      throw new Error('Header CSV thiếu cột Tracking. Header: ' + headers.join(' | '));
    }

    const rows = lines.slice(1).map(line => {
      const c = line.split(',');
      return {
        tracking: (c[idxTracking] || '').trim().replace(/^"|"$/g, ''),
        operator: idxOperator >= 0 ? (c[idxOperator] || '').trim().replace(/^"|"$/g, '') : null,
        synced_at: new Date().toISOString(),
      };
    }).filter(r => r.tracking);

    // Dedupe
    const seen = new Map<string, typeof rows[0]>();
    for (const r of rows) seen.set(r.tracking, r);
    const uniqueRows = Array.from(seen.values());

    // Xoá toàn bộ rồi insert lại
    const { error: delErr } = await supabaseAdmin
      .from('done_orders')
      .delete()
      .neq('tracking', '___none___');
    if (delErr) throw new Error('Xoá lỗi: ' + delErr.message);

    // Insert theo lô 500
    for (let i = 0; i < uniqueRows.length; i += 500) {
      const batch = uniqueRows.slice(i, i + 500);
      const { error } = await supabaseAdmin.from('done_orders').insert(batch);
      if (error) throw new Error('Insert lỗi: ' + error.message);
    }

    return NextResponse.json({
      ok: true,
      count: uniqueRows.length,
      dupRemoved: rows.length - uniqueRows.length,
      syncedAt: new Date().toISOString(),
    });
  } catch (e: any) {
    console.error('[sync-done]', e);
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 500 });
  }
}
