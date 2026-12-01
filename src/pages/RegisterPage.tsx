/**
 * File: src/pages/RegisterPage.tsx
 * Purpose: Open account registration page (`Full Name`, `Email`, `Password`, `Confirm Password`)
 *   for VARTA Meeting Organizers and Participants. Dispatches verification links + 6-digit OTPs
 *   via `auth-email` (Gmail SMTP / Vault pipeline), handles one-click link & manual OTP verification,
 *   creates `public.profiles`, and preserves `?redirect=` links so invited users return to their meeting.
 * Connected files:
 *   - `src/App.tsx` (routes `/register` and `/signup`)
 *   - `src/contexts/AuthContext.tsx` (`refreshProfile()`)
 *   - `supabase/functions/auth-email/index.ts` (`signup`, `resend_signup`)
 *   - `src/pages/LoginPage.tsx` (linked for existing accounts)
 */
import React, { useEffect, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { motion } from 'framer-motion'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  RefreshCw,
  ShieldAlert,
  User,
} from 'lucide-react'
import type { EmailOtpType } from '@supabase/supabase-js'
import { invokeEdgeFunction, supabase } from '../lib/supabase'
import { generateStrongPassword, sanitizeRedirectPath } from '../lib/utils'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'

export function RegisterPage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { refreshProfile } = useAuth()
  const { toast } = useToast()

  const redirectParam = searchParams.get('redirect')
  const redirectTarget = sanitizeRedirectPath(redirectParam, '/dashboard')
  const loginHref = redirectParam
    ? `/login?redirect=${encodeURIComponent(redirectParam)}`
    : '/login'

  const tokenHash = searchParams.get('token_hash') ?? ''
  const linkVerifyType = (searchParams.get('type') ?? 'signup') as EmailOtpType
  const linkEmail = searchParams.get('email') ?? ''

  const [fullName, setFullName] = useState('')
  const [email, setEmail] = useState(linkEmail)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [copiedPassword, setCopiedPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [pendingConfirmation, setPendingConfirmation] = useState(false)
  const [verificationType, setVerificationType] = useState<'signup' | 'magiclink'>('signup')
  const [otpCode, setOtpCode] = useState('')
  const [verifyingOtp, setVerifyingOtp] = useState(false)
  const [resending, setResending] = useState(false)
  const [verifyingLink, setVerifyingLink] = useState(Boolean(tokenHash))

  // Automatically verify email when user clicks the verification link (`?token_hash=...&type=...`)
  useEffect(() => {
    if (!tokenHash) return
    let active = true
    setVerifyingLink(true)
    setError(null)

    const validType: EmailOtpType =
      linkVerifyType === 'magiclink' || linkVerifyType === 'email' ? linkVerifyType : 'signup'

    supabase.auth
      .verifyOtp({ token_hash: tokenHash, type: validType })
      .then(async ({ data, error: verifyErr }) => {
        if (!active) return
        if (verifyErr) {
          setVerifyingLink(false)
          setPendingConfirmation(Boolean(linkEmail))
          setError(verifyErr.message || 'Verification link expired or already used. Enter your 6-digit code or resend.')
          return
        }

        if (data.user) {
          const cleanEmail = (data.user.email || linkEmail).trim().toLowerCase()
          const resolvedName = String(
            data.user.user_metadata?.full_name || cleanEmail.split('@')[0] || 'VARTA User'
          ).trim()
          if (cleanEmail) {
            await supabase
              .from('profiles')
              .upsert({ id: data.user.id, full_name: resolvedName, email: cleanEmail }, { onConflict: 'id' })
          }
        }

        await refreshProfile()
        toast({
          type: 'success',
          title: 'Email Verified',
          description: redirectParam ? 'Redirecting you to your meeting...' : 'Welcome to VARTA!',
        })
        navigate(redirectTarget, { replace: true })
      })
      .catch((err) => {
        if (!active) return
        setVerifyingLink(false)
        setError(err instanceof Error ? err.message : 'Unable to verify email link.')
      })

    return () => {
      active = false
    }
  }, [tokenHash, linkVerifyType, linkEmail, redirectParam, redirectTarget, refreshProfile, toast, navigate])

  const handleGeneratePassword = () => {
    const generated = generateStrongPassword(12)
    setPassword(generated)
    setConfirmPassword(generated)
    setShowPassword(true)
    setCopiedPassword(false)
  }

  const handleCopyPassword = async () => {
    if (!password) return
    try {
      await navigator.clipboard.writeText(password)
      setCopiedPassword(true)
      setTimeout(() => setCopiedPassword(false), 2000)
    } catch {
      toast({ type: 'error', title: 'Clipboard blocked', description: 'Copy the password manually.' })
    }
  }

  const handleCreateAccount = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)

    const cleanName = fullName.trim()
    const cleanEmail = email.trim().toLowerCase()

    if (!cleanName) {
      setError('Full Name is required.')
      return
    }
    if (!cleanEmail) {
      setError('Email Address is required.')
      return
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters long.')
      return
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.')
      return
    }

    setLoading(true)
    try {
      const res = await invokeEdgeFunction<{
        ok: boolean
        verification_type?: 'signup' | 'magiclink'
        message?: string
      }>(
        'auth-email',
        {
          action: 'signup',
          full_name: cleanName,
          email: cleanEmail,
          password,
          redirect_to: redirectTarget,
          app_origin: window.location.origin,
        },
        false
      )

      setVerificationType(res.verification_type === 'magiclink' ? 'magiclink' : 'signup')
      setPendingConfirmation(true)
      toast({
        type: 'success',
        title: 'Verification Email Sent',
        description: `Check ${cleanEmail} for your verification link or 6-digit code.`,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create account')
    } finally {
      setLoading(false)
    }
  }

  const handleVerifyCode = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    const cleanEmail = email.trim().toLowerCase()
    const cleanCode = otpCode.trim()
    if (!cleanEmail || !cleanCode) {
      setError('Enter the 6-digit verification code sent to your email.')
      return
    }

    setVerifyingOtp(true)
    try {
      const otpType: EmailOtpType = verificationType === 'magiclink' ? 'email' : 'signup'
      const { data, error: verifyErr } = await supabase.auth.verifyOtp({
        email: cleanEmail,
        token: cleanCode,
        type: otpType,
      })

      if (verifyErr) {
        setError(verifyErr.message || 'Invalid or expired verification code.')
        return
      }

      if (data.user) {
        const resolvedName = fullName.trim() || String(data.user.user_metadata?.full_name || cleanEmail.split('@')[0])
        await supabase
          .from('profiles')
          .upsert({ id: data.user.id, full_name: resolvedName, email: cleanEmail }, { onConflict: 'id' })
      }

      await refreshProfile()
      toast({
        type: 'success',
        title: 'Account Verified',
        description: redirectParam ? 'Redirecting you to your meeting...' : 'Welcome to VARTA!',
      })
      navigate(redirectTarget, { replace: true })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not verify code.')
    } finally {
      setVerifyingOtp(false)
    }
  }

  const handleResendVerification = async () => {
    const cleanEmail = email.trim().toLowerCase()
    if (!cleanEmail || resending) return
    setError(null)
    setResending(true)
    try {
      const res = await invokeEdgeFunction<{
        ok: boolean
        verification_type?: 'signup' | 'magiclink'
      }>(
        'auth-email',
        {
          action: 'resend_signup',
          email: cleanEmail,
          redirect_to: redirectTarget,
          app_origin: window.location.origin,
        },
        false
      )
      setVerificationType(res.verification_type === 'magiclink' ? 'magiclink' : 'signup')
      toast({
        type: 'success',
        title: 'Verification Email Resent',
        description: `Sent a fresh verification link and code to ${cleanEmail}.`,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resend verification email.')
    } finally {
      setResending(false)
    }
  }

  return (
    <div className="min-h-screen varta-canvas flex items-center justify-center p-4 sm:p-8">
      <motion.div
        initial={{ opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
        className="w-full max-w-md varta-card rounded-[28px] p-8 sm:p-9"
      >
        <div className="mb-6">
          <Link to={loginHref} className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#6E748C] hover:text-[#151722] mb-4">
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Login
          </Link>

          <div className="flex items-center gap-2.5 mb-2">
            <div className="h-9 w-9 rounded-xl bg-gradient-to-br from-[#4749EB] to-[#6163F6] flex items-center justify-center text-white font-display font-bold">
              V
            </div>
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-[#4D4CEF]/10 text-[#4D4CEF] border border-[#4D4CEF]/20">
              Create VARTA Account
            </span>
          </div>

          <h1 className="font-display text-2xl font-bold text-[#151722] tracking-tight">Sign Up</h1>
          <p className="text-xs text-[#6E748C] mt-1">
            {redirectParam
              ? 'Create your account to continue into the meeting.'
              : 'Create an account to host and manage VARTA video meetings.'}
          </p>
        </div>

        {verifyingLink ? (
          <div className="p-6 rounded-2xl bg-[#F6F7FB] border border-[#E5E8F2] text-center space-y-3">
            <div className="h-9 w-9 rounded-full border-2 border-[#4D4CEF] border-t-transparent animate-spin mx-auto" />
            <p className="text-sm font-bold text-[#151722]">Verifying your email...</p>
            <p className="text-xs text-[#6E748C]">Activating your VARTA account and signing you in.</p>
          </div>
        ) : pendingConfirmation ? (
          <div className="space-y-4">
            <div className="p-5 rounded-2xl bg-emerald-50 border border-emerald-200 space-y-2.5">
              <div className="flex items-center gap-2 text-emerald-800 font-bold text-sm">
                <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0" />
                Account Created — Verify Email
              </div>
              <p className="text-xs text-emerald-800 leading-relaxed">
                We sent a verification link and a 6-digit code to{' '}
                <strong>{email.trim().toLowerCase()}</strong>. Click the link in your email or enter the code below:
              </p>
            </div>

            <form onSubmit={handleVerifyCode} className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-[#454A62] mb-1.5">6-Digit Verification Code</label>
                <div className="relative">
                  <KeyRound className="h-4 w-4 text-[#8D92A8] absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    required
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value.trim())}
                    placeholder="Enter 6-digit code"
                    className="varta-input w-full pl-10 pr-4 py-2.5 rounded-2xl font-mono text-sm tracking-widest"
                  />
                </div>
              </div>

              {error && (
                <div className="p-3 rounded-2xl bg-rose-50 border border-rose-200 text-xs font-medium text-rose-700 flex items-start gap-2">
                  <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-rose-600" />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={verifyingOtp || !otpCode.trim()}
                className="w-full py-3 px-5 rounded-full bg-[#4D4CEF] hover:bg-[#3E3EE0] disabled:opacity-50 text-white font-semibold text-sm flex items-center justify-center gap-2 shadow-sm transition-all cursor-pointer"
              >
                {verifyingOtp ? 'Verifying...' : 'Verify & Continue'}
                <ArrowRight className="h-4 w-4" />
              </button>
            </form>

            <div className="flex items-center justify-between gap-2 pt-1 text-xs">
              <button
                type="button"
                onClick={handleResendVerification}
                disabled={resending}
                className="inline-flex items-center gap-1.5 font-semibold text-[#4D4CEF] hover:underline disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${resending ? 'animate-spin' : ''}`} />
                {resending ? 'Resending...' : 'Resend verification email'}
              </button>
              <Link to={loginHref} className="font-semibold text-[#6E748C] hover:text-[#151722]">
                Go to Login →
              </Link>
            </div>
          </div>
        ) : (
          <form onSubmit={handleCreateAccount} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-[#454A62] mb-1.5">Full Name</label>
              <div className="relative">
                <User className="h-4 w-4 text-[#8D92A8] absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Alex Johnson"
                  className="varta-input w-full pl-10 pr-4 py-2.5 rounded-2xl text-sm"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-[#454A62] mb-1.5">Email Address</label>
              <div className="relative">
                <Mail className="h-4 w-4 text-[#8D92A8] absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="varta-input w-full pl-10 pr-4 py-2.5 rounded-2xl text-sm"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <label className="block text-xs font-semibold text-[#454A62]">Password</label>
                <div className="flex items-center gap-3">
                  {password && (
                    <button
                      type="button"
                      onClick={handleCopyPassword}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#454A62] hover:text-[#151722]"
                    >
                      {copiedPassword ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-600" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          Copy
                        </>
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleGeneratePassword}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#4D4CEF] hover:underline"
                  >
                    <KeyRound className="h-3 w-3" />
                    Generate Strong Password
                  </button>
                </div>
              </div>
              <div className="relative">
                <Lock className="h-4 w-4 text-[#8D92A8] absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Minimum 8 characters"
                  className="varta-input w-full pl-10 pr-10 py-2.5 rounded-2xl text-sm"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-[#8D92A8] hover:text-[#151722]"
                  aria-label="Toggle password visibility"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-[#454A62] mb-1.5">Confirm Password</label>
              <div className="relative">
                <Lock className="h-4 w-4 text-[#8D92A8] absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={8}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter your password"
                  className="varta-input w-full pl-10 pr-4 py-2.5 rounded-2xl text-sm"
                />
              </div>
            </div>

            {error && (
              <div className="p-3 rounded-2xl bg-rose-50 border border-rose-200 text-xs font-medium text-rose-700 flex items-start gap-2">
                <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-rose-600" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3 px-5 rounded-full bg-[#15161C] hover:bg-[#262835] disabled:opacity-50 text-white font-semibold text-sm flex items-center justify-center gap-2 shadow-[0_12px_26px_-8px_rgba(21,22,28,0.45)] transition-all cursor-pointer"
            >
              {loading ? 'Creating Account...' : 'Create Account'}
              <ArrowRight className="h-4 w-4" />
            </button>
          </form>
        )}

        <div className="mt-5 pt-5 border-t border-[#EEF0F7] flex items-center justify-between text-xs gap-2">
          <span className="text-[#6E748C]">Already have an account?</span>
          <Link to={loginHref} className="font-semibold text-[#4D4CEF] hover:underline shrink-0">
            Login →
          </Link>
        </div>
      </motion.div>
    </div>
  )
}
