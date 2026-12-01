/**
 * Edge Function: auth-email
 * Purpose: Handles VARTA authentication emails via the project's Gmail SMTP / Vault / Resend
 *   pipeline (`dispatchVartaEmail` in `_shared/mailer.ts`), bypassing Supabase GoTrue's
 *   rate-limited default mailer so both signup verification and password reset emails deliver reliably.
 *
 * Actions:
 *   - `signup`: Creates an unconfirmed Auth user via `admin.generateLink({ type: 'signup' })`
 *     (or updates an unconfirmed retry), generates a verification link + 6-digit OTP code,
 *     and sends the verification email via Gmail SMTP. Rejects already-confirmed accounts (409).
 *   - `resend_signup`: Re-generates a verification link + 6-digit OTP for an unconfirmed account.
 *   - `recovery` (default): Checks `public.profiles`, returns 404 if unregistered, and sends
 *     a password reset link + 6-digit recovery OTP code.
 */
import { createClient } from 'npm:@supabase/supabase-js@2.49.4'
import { dispatchVartaEmail, getAppUrl, getRuntimeMailConfig } from '../_shared/mailer.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function getSecretKey(): string {
  const secretKeysRaw = Deno.env.get('SUPABASE_SECRET_KEYS')
  if (secretKeysRaw) {
    try {
      const parsed = JSON.parse(secretKeysRaw)
      if (parsed?.default) return parsed.default
    } catch {
      // ignore
    }
  }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sanitizeRelativeRedirect(raw: unknown, fallback = '/dashboard'): string {
  const value = String(raw ?? '').trim()
  if (!value || !value.startsWith('/') || value.startsWith('//')) return fallback
  return value
}

function resolveSafeAppOrigin(bodyOrigin: unknown, req: Request, defaultUrl: string): string {
  const candidate = String(bodyOrigin || req.headers.get('origin') || '')
    .trim()
    .replace(/\/+$/, '')
  if (!candidate) return defaultUrl
  try {
    const parsed = new URL(candidate)
    if (parsed.origin === new URL(defaultUrl).origin) return parsed.origin
    if (parsed.protocol === 'https:' && parsed.hostname.endsWith('.vercel.app')) return parsed.origin
    if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return parsed.origin
    }
  } catch {
    // ignore malformed URL
  }
  return defaultUrl
}

function buildVerificationEmailHtml(params: {
  fullName: string
  verifyUrl: string
  emailOtp?: string
}): string {
  const safeName = escapeHtml(params.fullName)
  const safeUrl = escapeHtml(params.verifyUrl)
  const safeOtp = params.emailOtp ? escapeHtml(params.emailOtp) : ''

  return [
    '<div style="font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, sans-serif; max-width: 580px; margin: 0 auto; padding: 28px; background: #ffffff; border: 1px solid #E5E8F2; border-radius: 20px;">',
    '  <div style="display: inline-block; padding: 6px 14px; border-radius: 999px; background: #EFF1F8; color: #4D4CEF; font-size: 12px; font-weight: 700; margin-bottom: 14px;">VARTA Account Verification</div>',
    '  <h2 style="color: #151722; font-size: 22px; font-weight: 700; margin: 0 0 8px 0;">Verify your email address</h2>',
    '  <p style="color: #454A62; font-size: 14px; line-height: 1.6; margin: 0 0 18px 0;">Hello <strong>' + safeName + '</strong>,<br/><br/>Welcome to VARTA! Click the button below or enter the 6-digit verification code on the sign-up screen to activate your account.</p>',
    safeOtp
      ? '  <div style="background: #F8F9FD; border: 1px solid #E9ECF6; border-radius: 14px; padding: 14px 16px; margin: 18px 0; text-align: center;">' +
        '    <div style="font-size: 11px; font-weight: 600; color: #6E748C; text-transform: uppercase; letter-spacing: 0.08em;">Verification Code</div>' +
        '    <div style="font-family: monospace; font-size: 24px; font-weight: 800; letter-spacing: 0.25em; color: #151722; margin-top: 4px;">' + safeOtp + '</div>' +
        '  </div>'
      : '',
    '  <div style="text-align: center; margin: 24px 0;">',
    '    <a href="' + safeUrl + '" style="display: inline-block; background: #4D4CEF; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 13px 30px; border-radius: 999px;">Verify Email &amp; Continue</a>',
    '    <div style="margin-top: 10px; font-size: 11px; color: #8D92A8; word-break: break-all;">Or copy link: <a href="' + safeUrl + '" style="color: #4D4CEF;">' + safeUrl + '</a></div>',
    '  </div>',
    '  <div style="border-top: 1px solid #EEF0F7; margin-top: 18px; padding-top: 12px; font-size: 11px; color: #8D92A8;">Regards,<br/>VARTA Meeting Platform</div>',
    '</div>',
  ].join('\n')
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405)

  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const action = String(body.action || 'recovery').trim()
    const rawEmail = String(body.email ?? '').trim().toLowerCase()

    if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      return jsonResponse({ error: 'Please enter a valid email address.' }, 400)
    }

    const supabaseAdmin = createClient(Deno.env.get('SUPABASE_URL') ?? '', getSecretKey(), {
      auth: { autoRefreshToken: false, persistSession: false },
    })

    const runtimeCfg = await getRuntimeMailConfig(supabaseAdmin)
    const defaultAppUrl = await getAppUrl(supabaseAdmin, runtimeCfg)
    const appUrl = resolveSafeAppOrigin(body.app_origin, req, defaultAppUrl)

    // -------------------------------------------------------------------------
    // Action 1: New User Sign Up & Verification Email via VARTA SMTP
    // -------------------------------------------------------------------------
    if (action === 'signup' || action === 'resend_signup') {
      const fullName = String(body.full_name ?? '').trim()
      const password = String(body.password ?? '')
      const redirectToPath = sanitizeRelativeRedirect(body.redirect_to, '/dashboard')

      if (action === 'signup') {
        if (!fullName) {
          return jsonResponse({ error: 'Full Name is required.' }, 400)
        }
        if (password.length < 8) {
          return jsonResponse({ error: 'Password must be at least 8 characters long.' }, 400)
        }
      }

      // Check existing account state in `profiles` + `auth.users`
      const { data: existingProfile } = await supabaseAdmin
        .from('profiles')
        .select('id, full_name, email')
        .eq('email', rawEmail)
        .maybeSingle()

      let existingAuthUser: { id: string; email_confirmed_at?: string | null; user_metadata?: Record<string, unknown> } | null = null
      if (existingProfile?.id) {
        const { data: userRes } = await supabaseAdmin.auth.admin.getUserById(existingProfile.id)
        if (userRes?.user) {
          existingAuthUser = userRes.user
        }
      } else {
        const { data: listRes } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1000 })
        const matched = listRes?.users?.find((u) => (u.email || '').trim().toLowerCase() === rawEmail)
        if (matched) {
          existingAuthUser = matched
        }
      }

      if (existingAuthUser?.email_confirmed_at) {
        return jsonResponse(
          { error: 'An account with this email is already registered. Please log in instead.' },
          409
        )
      }

      if (action === 'resend_signup' && !existingAuthUser) {
        return jsonResponse({ error: 'No pending registration found for this email. Please sign up first.' }, 404)
      }

      let displayName =
        fullName ||
        existingProfile?.full_name ||
        String(existingAuthUser?.user_metadata?.full_name || rawEmail.split('@')[0] || 'VARTA User')

      let linkProperties: {
        hashed_token?: string
        email_otp?: string
        action_link?: string
        verification_type?: string
      } | null = null
      let verifyType: 'signup' | 'magiclink' = 'signup'

      if (existingAuthUser) {
        // Existing unconfirmed user: sync updated password/name (on signup retry) and issue fresh confirmation magiclink
        if (action === 'signup') {
          const { error: updErr } = await supabaseAdmin.auth.admin.updateUserById(existingAuthUser.id, {
            password,
            user_metadata: { full_name: displayName },
          })
          if (updErr) {
            return jsonResponse({ error: updErr.message }, 400)
          }
          await supabaseAdmin
            .from('profiles')
            .upsert({ id: existingAuthUser.id, full_name: displayName, email: rawEmail }, { onConflict: 'id' })
        }

        const { data: magicData, error: magicErr } = await supabaseAdmin.auth.admin.generateLink({
          type: 'magiclink',
          email: rawEmail,
          options: { redirectTo: `${appUrl}${redirectToPath}` },
        })
        if (magicErr || !magicData?.properties) {
          return jsonResponse({ error: magicErr?.message ?? 'Could not generate verification link.' }, 500)
        }
        linkProperties = magicData.properties
        verifyType = 'magiclink'
      } else {
        // Brand-new account: create unconfirmed Auth user + generate verification link & OTP without GoTrue's rate-limited mailer
        const { data: signupData, error: signupErr } = await supabaseAdmin.auth.admin.generateLink({
          type: 'signup',
          email: rawEmail,
          password,
          options: {
            data: { full_name: displayName },
            redirectTo: `${appUrl}${redirectToPath}`,
          },
        })

        if (signupErr || !signupData?.properties) {
          return jsonResponse({ error: signupErr?.message ?? 'Could not create account.' }, 400)
        }

        if (signupData.user?.id) {
          await supabaseAdmin
            .from('profiles')
            .upsert({ id: signupData.user.id, full_name: displayName, email: rawEmail }, { onConflict: 'id' })
        }
        linkProperties = signupData.properties
        verifyType = 'signup'
      }

      const tokenHash = linkProperties?.hashed_token ?? ''
      const emailOtp = linkProperties?.email_otp ?? ''
      const verifyUrl = tokenHash
        ? `${appUrl}/register?token_hash=${encodeURIComponent(tokenHash)}&type=${encodeURIComponent(verifyType)}&email=${encodeURIComponent(rawEmail)}&redirect=${encodeURIComponent(redirectToPath)}`
        : linkProperties?.action_link || `${appUrl}/register`

      const html = buildVerificationEmailHtml({
        fullName: displayName,
        verifyUrl,
        emailOtp,
      })

      const mailRes = await dispatchVartaEmail(supabaseAdmin, {
        to: [rawEmail],
        subject: 'Verify Your VARTA Account Email',
        html,
      })

      if (mailRes.status !== 'sent') {
        return jsonResponse(
          { error: mailRes.error || 'Could not send verification email. Check SMTP configuration.' },
          502
        )
      }

      return jsonResponse({
        ok: true,
        verification_type: verifyType,
        message: `Verification link and 6-digit code sent to ${rawEmail}.`,
      })
    }

    // -------------------------------------------------------------------------
    // Action 2: Password Recovery for Registered Users (default)
    // -------------------------------------------------------------------------
    const { data: profile, error: profErr } = await supabaseAdmin
      .from('profiles')
      .select('id, full_name, email')
      .eq('email', rawEmail)
      .maybeSingle()

    if (profErr) return jsonResponse({ error: profErr.message }, 500)
    if (!profile) {
      return jsonResponse({ error: 'No registered VARTA account exists for this email address.' }, 404)
    }

    const { data: linkData, error: linkErr } = await supabaseAdmin.auth.admin.generateLink({
      type: 'recovery',
      email: rawEmail,
      options: { redirectTo: `${appUrl}/reset-password` },
    })

    if (linkErr || !linkData?.properties) {
      return jsonResponse({ error: linkErr?.message ?? 'Could not generate password reset link.' }, 500)
    }

    const tokenHash = linkData.properties.hashed_token
    const emailOtp = linkData.properties.email_otp
    const resetUrl = tokenHash
      ? `${appUrl}/reset-password?token_hash=${encodeURIComponent(tokenHash)}&type=recovery`
      : linkData.properties.action_link

    const html = [
      '<div style="font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, sans-serif; max-width: 580px; margin: 0 auto; padding: 28px; background: #ffffff; border: 1px solid #E5E8F2; border-radius: 20px;">',
      '  <div style="display: inline-block; padding: 6px 14px; border-radius: 999px; background: #EFF1F8; color: #4D4CEF; font-size: 12px; font-weight: 700; margin-bottom: 14px;">VARTA Password Recovery</div>',
      '  <h2 style="color: #151722; font-size: 22px; font-weight: 700; margin: 0 0 8px 0;">Reset Your Password</h2>',
      '  <p style="color: #454A62; font-size: 14px; line-height: 1.6; margin: 0 0 18px 0;">Hello <strong>' + escapeHtml(profile.full_name) + '</strong>, click the button below or use the one-time code to reset your VARTA account password.</p>',
      emailOtp
        ? '  <div style="background: #F8F9FD; border: 1px solid #E9ECF6; border-radius: 14px; padding: 14px 16px; margin: 18px 0; text-align: center;">' +
          '    <div style="font-size: 11px; font-weight: 600; color: #6E748C; text-transform: uppercase; letter-spacing: 0.08em;">Recovery Code</div>' +
          '    <div style="font-family: monospace; font-size: 24px; font-weight: 800; letter-spacing: 0.25em; color: #151722; margin-top: 4px;">' + escapeHtml(emailOtp) + '</div>' +
          '  </div>'
        : '',
      '  <div style="text-align: center; margin: 24px 0;">',
      '    <a href="' + escapeHtml(resetUrl) + '" style="display: inline-block; background: #4D4CEF; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 14px; padding: 12px 28px; border-radius: 999px;">Reset Password</a>',
      '    <div style="margin-top: 10px; font-size: 11px; color: #8D92A8; word-break: break-all;">Direct Link: <a href="' + escapeHtml(resetUrl) + '" style="color: #4D4CEF;">' + escapeHtml(resetUrl) + '</a></div>',
      '  </div>',
      '</div>',
    ].join('\n')

    const mailRes = await dispatchVartaEmail(supabaseAdmin, {
      to: [profile.email],
      subject: 'Reset Your VARTA Account Password',
      html,
    })

    if (mailRes.status !== 'sent') {
      return jsonResponse({ error: mailRes.error || 'Could not dispatch reset email.' }, 502)
    }

    return jsonResponse({
      ok: true,
      message: 'A password reset link and one-time recovery code have been sent to your email.',
    })
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : 'Unexpected server error' }, 500)
  }
})
