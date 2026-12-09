import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase';
import { getResend } from '@/lib/resend';

// Shared auth for admin-only routes (GET list + PATCH status).
// Token via ?token= query param or Authorization: Bearer header.
// Same fallback chain as app/admin/leads/page.tsx.
function isAuthorized(request: NextRequest): boolean {
  const adminPassword =
    process.env.ADMIN_PASSWORD ||
    process.env.NEXT_PUBLIC_ADMIN_PASSWORD ||
    'admin123';
  const url = new URL(request.url);
  const token = url.searchParams.get('token');
  const authHeader = request.headers.get('authorization');
  const provided =
    token || (authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null);
  return !!provided && provided === adminPassword;
}

// POST - Create a new lead
export async function POST(request: NextRequest) {
  try {
    const supabaseAdmin = getSupabaseAdmin();
    if (!supabaseAdmin) {
      return NextResponse.json(
        { error: 'Supabase não configurado. Configure NEXT_PUBLIC_SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY.' },
        { status: 500 }
      );
    }

    const body = await request.json();
    const { name, phone, email, insurance_type, coverage_amount, state, utm_source, utm_medium, utm_campaign, utm_term } = body;

    // Validate required fields
    if (!name || !phone || !email || !insurance_type) {
      return NextResponse.json(
        { error: 'Campos obrigatórios: nome, telefone, email, tipo de seguro.' },
        { status: 400 }
      );
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json(
        { error: 'Email inválido.' },
        { status: 400 }
      );
    }

    const utm = {
      utm_source: utm_source || null,
      utm_medium: utm_medium || null,
      utm_campaign: utm_campaign || null,
      utm_term: utm_term || null,
    };

    const baseLead = {
      site: 'calcula-seguro',
      lead_type: insurance_type,
      name: name.trim(),
      phone: phone.trim(),
      email: email.trim().toLowerCase(),
      data: {
        insurance_type,
        coverage_amount: coverage_amount || null,
        state: state || null,
        submitted_from: request.headers.get('referer') || null,
        user_agent: request.headers.get('user-agent') || null,
      },
      status: 'new',
    };

    // Insert lead into Supabase using unified schema
    let { data, error } = await supabaseAdmin
      .from('leads')
      .insert({ ...baseLead, ...utm })
      .select('id')
      .single();

    // Fallback: produção pode não ter as colunas utm_* (migração
    // add_utm_fields.sql pendente). Nesse caso, guarda os UTMs no JSONB
    // data para não perder o lead.
    if (error && /column|schema/i.test(error.message || '')) {
      console.warn('Insert com colunas UTM falhou, usando fallback JSONB:', error.message);
      ({ data, error } = await supabaseAdmin
        .from('leads')
        .insert({ ...baseLead, data: { ...baseLead.data, ...utm } })
        .select('id')
        .single());
    }

    if (error) {
      console.error('Supabase insert error:', error);
      return NextResponse.json(
        { error: 'Erro ao salvar lead. Tente novamente.' },
        { status: 500 }
      );
    }

    // Send email notification on new lead
    const leadId = data?.id ?? null;
    const resend = getResend();
    if (resend && leadId) {
      const notifyEmail = process.env.LEAD_NOTIFY_EMAIL || process.env.RESEND_FROM_EMAIL?.replace(/^.*<([^>]+)>.*$/, '$1') || 'contato@consistencylabs.dev';
      const fromEmail = process.env.RESEND_FROM_EMAIL || 'Calcula Seguro <noreply@calculaseguro.com.br>';
      resend.emails.send({
        from: fromEmail,
        to: notifyEmail,
        subject: `[Novo Lead] ${insurance_type.toUpperCase()} — ${name}`,
        html: `
          <h2>Novo Lead — Calcula Seguro</h2>
          <table style="border-collapse:collapse;width:100%;max-width:500px">
            <tr><td style="padding:8px;border:1px solid #ddd;font-weight:bold">Nome</td><td style="padding:8px;border:1px solid #ddd">${name}</td></tr>
            <tr><td style="padding:8px;border:1px solid #ddd;font-weight:bold">Telefone</td><td style="padding:8px;border:1px solid #ddd">${phone}</td></tr>
            <tr><td style="padding:8px;border:1px solid #ddd;font-weight:bold">Email</td><td style="padding:8px;border:1px solid #ddd">${email}</td></tr>
            <tr><td style="padding:8px;border:1px solid #ddd;font-weight:bold">Tipo de Seguro</td><td style="padding:8px;border:1px solid #ddd">${insurance_type}</td></tr>
            ${coverage_amount ? `<tr><td style="padding:8px;border:1px solid #ddd;font-weight:bold">Cobertura</td><td style="padding:8px;border:1px solid #ddd">R$ ${coverage_amount}</td></tr>` : ''}
            ${state ? `<tr><td style="padding:8px;border:1px solid #ddd;font-weight:bold">Estado</td><td style="padding:8px;border:1px solid #ddd">${state}</td></tr>` : ''}
            ${utm_source ? `<tr><td style="padding:8px;border:1px solid #ddd;font-weight:bold">UTM Source</td><td style="padding:8px;border:1px solid #ddd">${utm_source}</td></tr>` : ''}
          </table>
          <p style="margin-top:16px"><a href="https://calculaseguro.com.br/admin/leads" style="color:#4f46e5">Ver no painel de leads →</a></p>
        `,
      }).catch((emailErr) => {
        console.error('Resend notification error:', emailErr);
      });
    }

    return NextResponse.json({
      success: true,
      lead_id: data?.id ?? null,
      message: 'Lead cadastrado com sucesso!',
    });
  } catch (err) {
    console.error('API /api/leads error:', err);
    return NextResponse.json(
      { error: 'Erro interno do servidor.' },
      { status: 500 }
    );
  }
}

// GET - List leads (admin only)
export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const supabaseAdmin = getSupabaseAdmin();
    if (!supabaseAdmin) {
      return NextResponse.json(
        { error: 'Supabase não configurado.' },
        { status: 500 }
      );
    }

    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');
    const site = searchParams.get('site') || 'calcula-seguro';

    let query = supabaseAdmin
      .from('leads')
      .select('*')
      .eq('site', site)
      .order('created_at', { ascending: false })
      .limit(500);

    if (status && status !== 'all') {
      query = query.eq('status', status);
    }

    const { data, error } = await query;

    if (error) {
      console.error('Supabase query error:', error);
      return NextResponse.json(
        { error: 'Erro ao buscar leads.' },
        { status: 500 }
      );
    }

    return NextResponse.json({ leads: data || [] });
  } catch (err) {
    console.error('API /api/leads GET error:', err);
    return NextResponse.json(
      { error: 'Erro interno do servidor.' },
      { status: 500 }
    );
  }
}

// PATCH - Update lead status (admin only)
export async function PATCH(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const supabaseAdmin = getSupabaseAdmin();
    if (!supabaseAdmin) {
      return NextResponse.json(
        { error: 'Supabase não configurado.' },
        { status: 500 }
      );
    }

    const body = await request.json();
    const { id, status } = body;

    if (!id || !status) {
      return NextResponse.json(
        { error: 'ID e status são obrigatórios.' },
        { status: 400 }
      );
    }

    const validStatuses = ['new', 'contacted', 'qualified', 'converted', 'rejected'];
    if (!validStatuses.includes(status)) {
      return NextResponse.json(
        { error: 'Status inválido. Use: new, contacted, qualified, converted, rejected.' },
        { status: 400 }
      );
    }

    const { error } = await supabaseAdmin
      .from('leads')
      .update({ status })
      .eq('id', id);

    if (error) {
      console.error('Supabase update error:', error);
      return NextResponse.json(
        { error: 'Erro ao atualizar status.' },
        { status: 500 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error('API /api/leads PATCH error:', err);
    return NextResponse.json(
      { error: 'Erro interno do servidor.' },
      { status: 500 }
    );
  }
}
