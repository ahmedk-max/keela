// Live Firestore -> screen-shaped data. Subscribes to every collection (data is
// tiny and single-user, so onSnapshot everywhere) and adapts the raw documents
// into the exact shapes the ported design screens expect (see data.jsx contract).
//
// Derived client-side (DATA_MODEL.md: "computed in the client, not stored"):
//   - netWorth  = sum of asset current balances
//   - thisMonth = income vs (this month's transactions + monthly bills)
//   - snapshots = real history if present, else a single current-month point
import { useEffect, useMemo, useState } from 'react'
import { collection, collectionGroup, doc, onSnapshot } from 'firebase/firestore'
import { db } from '../lib/firebase'
import { cap, catCode, fmt, NOW_MONTH } from '../lib/format'
import { DEMO, demoRaw } from './demo'
import { roundMoney } from '../lib/money.mjs'
import { deadlineMonth, paydayCycle } from '../lib/buckets.mjs'

// Warm fallback palette for goals / holdings / portfolios with no stored colour
// (mirrors lib/theme.js SWATCHES).
const COFFEE = [
  '#C4623A', '#E0913A', '#5C9A6A', '#C2607F', '#5570B8', '#A86A92',
  '#C2574E', '#8A6CB0', '#6B8A7A', '#C99A52', '#6F7787', '#94897A',
]

const hhmm = (createdAt) => {
  try {
    const d = createdAt && createdAt.toDate ? createdAt.toDate() : null
    if (!d) return ''
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  } catch {
    return ''
  }
}

const codeFromName = (name) => {
  const w = (name || '').split(/\s+/).filter(Boolean)
  const c = (w[0]?.[0] || '') + (w[1]?.[0] || w[0]?.[1] || '')
  return c.toUpperCase() || 'GL'
}

const byDateDesc = (a, b) => (b.date || '').localeCompare(a.date || '')

export function buildData(raw, today = new Date()) {
  const nowMonth = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`
  // group entries (collectionGroup) back under their parent goal/asset
  const entriesByParent = {}
  for (const e of raw.entries) {
    const parts = e.path.split('/') // e.g. goals/4/entries/1
    const key = parts[0] + '/' + parts[1]
    ;(entriesByParent[key] ||= []).push(e)
  }

  const goals = (raw.goals || []).map((g) => ({
    id: g.id,
    name: g.name,
    target: g.target,
    allocated: g.allocated || 0,
    spent: g.spent || 0,
    status: g.status || 'active',
    countSpending: !!g.countSpending,
    archived: !!g.archived, pinned: !!g.pinned, monthlyPlan: g.monthlyPlan ?? null,
    color: g.color || '#C4623A',
    code: codeFromName(g.name),
    targetDate: deadlineMonth(g.targetDate),
    note: g.note || '',
    entries: (entriesByParent['goals/' + g.id] || [])
      .slice()
      .sort(byDateDesc)
      .map((e) => ({ id: e.path?.split('/').at(-1), type: e.type, amount: e.amount, date: (e.date || '').slice(0, 10), note: e.note || '', balanceField: e.balanceField || null, revision: e.revision || 0 })),
  }))

  // Holdings (the `assets` collection). Cost-basis only: `allocated` is the SAR
  // basis currently held = the holding's balance; avg cost is basis ÷ units.
  // Robust to the pre-overhaul shape (no kind/units/portfolioId, old entry types).
  const isCashy = (s) => /\b(cash|reserve|savings|wallet|deposit)\b/i.test(s || '')
  const assets = (raw.assets || []).map((a, i) => {
    const kind = a.kind || (isCashy(a.category) || isCashy(a.name) ? 'cash' : 'position')
    const costBasis = a.allocated || 0
    const units = kind === 'cash' ? null : (a.units != null ? a.units : null)
    const avgCost = units && units > 0 ? costBasis / units : null
    return {
      id: a.id,
      portfolioId: a.portfolioId || null,
      name: a.name,
      kind,
      cat: cap(a.category || (kind === 'cash' ? 'Cash' : 'Investment')),
      code: catCode(a.category || (kind === 'cash' ? 'Cash' : 'Investment')),
      units,
      avgCost,
      invested: costBasis, // cost-basis only: invested == balance
      current: costBasis,
      costBasis,
      color: a.color || COFFEE[i % COFFEE.length],
      note: a.note || '',
      entries: (entriesByParent['assets/' + a.id] || [])
        .slice()
        .sort(byDateDesc)
        .map((e) => ({
          type: e.type, costRemoved: e.costRemoved ?? null,
          units: e.units != null ? e.units : null,
          price: e.price != null ? e.price : null,
          // new buy/sell/deposit/withdraw use `amount`; fall back to legacy fields
          amount: e.amount != null ? e.amount : (e.amountChange != null ? e.amountChange : (e.newBalance || 0)),
          date: (e.date || '').slice(0, 10),
          note: e.note || '',
        })),
    }
  })

  // Portfolios group holdings via portfolioId. Anything unmatched falls into a
  // synthetic default so a fresh / pre-overhaul account still renders.
  const portfoliosRaw = raw.portfolios || []
  const portfolios = portfoliosRaw.map((p, i) => ({
    id: p.id,
    name: p.name,
    target: p.target || 0,
    targetDate: (p.targetDate || '').slice(0, 7) || NOW_MONTH,
    color: p.color || COFFEE[i % COFFEE.length],
    note: p.note || '',
    holdings: assets.filter((h) => h.portfolioId === p.id),
  }))
  const known = new Set(portfoliosRaw.map((p) => p.id))
  const orphans = assets.filter((h) => !h.portfolioId || !known.has(h.portfolioId))
  if (orphans.length) {
    portfolios.push({
      id: '_default', name: 'Holdings', target: 0, targetDate: NOW_MONTH,
      color: '#BEB6A3', note: '', holdings: orphans, isDefault: true,
    })
  }
  for (const p of portfolios) {
    p.value = p.holdings.reduce((s, h) => s + h.current, 0)
    p.invested = p.value // cost-basis only
    p.count = p.holdings.length
  }

  const assetsTotal = assets.reduce((s, a) => s + a.current, 0)
  const savingsBalance = goals.reduce((s, g) => s + Math.max(0, (g.allocated || 0) - (g.spent || 0)), 0)
  const netWorth = assetsTotal + savingsBalance

  const txns = (raw.transactions || [])
    .map((t) => ({
      id: t.id,
      name: t.name,
      amount: t.amount,
      cat: cap(t.category || 'Other'),
      code: catCode(t.category || 'Other'),
      date: t.date,
      time: hhmm(t.createdAt),
      source: t.source || 'app',
      note: t.notes || '',
    }))
    .sort((a, b) => byDateDesc(a, b) || (b.time || '').localeCompare(a.time || ''))

  const bills = (raw.bills || []).map((b) => ({
    id: b.id,
    name: b.name,
    amount: b.amount,
    cat: cap(b.category || 'Other'),
    code: catCode(b.category || 'Other'),
    type: b.type || 'monthly',
    day: b.billingDay ?? null,
    sub: !!b.isSubscription,
  }))

  const p = raw.profile || {
    salary: 0, payday: 27, split: { save: 70, live: 30 },
    pactStart: '2024-10', pactEnd: '2027-10', currency: 'SAR',
  }

  // Salary lives in profile; other_income are extra streams.
  const income = [
    { id: 'salary', name: 'Salary', amount: p.salary || 0, code: 'SL', recurring: true },
    ...(raw.income || []).map((x) => ({
      id: x.id, name: x.name, amount: x.amount,
      code: catCode(x.name || 'IN'), recurring: !!x.isRecurring,
    })),
  ]

  // Pay-cycle window (payday -> next payday). "Month" = the 27->27 cycle.
  const payday = p.payday || 27
  const { cycleStart, cycleEnd } = paydayCycle(payday, today)

  const cycleTxns = txns.filter((t) => (t.date || '') >= cycleStart && (t.date || '') < cycleEnd)
  const variableSpent = roundMoney(cycleTxns.reduce((s, t) => s + t.amount, 0))
  const monthlyBills = bills.filter((b) => b.type === 'monthly')
  const fixed = roundMoney(monthlyBills.filter((b) => !b.sub).reduce((s, b) => s + b.amount, 0))
  const subs = roundMoney(monthlyBills.filter((b) => b.sub).reduce((s, b) => s + b.amount, 0))
  const monthlyIncome = income.filter((s) => s.recurring).reduce((s, x) => s + x.amount, 0)
  const saveTarget = p.split?.save ?? 70
  // Savings is capped at the pact target (saveTarget%). Unspent variable early in the
  // cycle is living money, not extra savings — don't let it inflate the headline.
  const savedCap = Math.round((monthlyIncome * saveTarget) / 100)
  const saved = Math.min(monthlyIncome - fixed - subs - variableSpent, savedCap)
  const rate = monthlyIncome > 0 ? Math.round((saved / monthlyIncome) * 100) : 0
  const liveBudget = Math.round((monthlyIncome * (100 - saveTarget)) / 100) // pact's "live on" share
  const variableBudget = Math.max(0, liveBudget - fixed - subs) // what's left for variable spending

  const cashflow = {
    income: monthlyIncome, fixed, subs, variableSpent, saved, rate, target: saveTarget,
    liveBudget, variableBudget, cycleStart, cycleEnd, payday,
  }
  const thisMonth = {
    income: monthlyIncome,
    spending: fixed + subs + variableSpent,
    kept: Math.max(0, Math.min(100, rate)),
    target: saveTarget,
  }

  let snapshots = (raw.snapshots || [])
    .map((s) => ({ m: s.monthKey, netWorth: s.netWorth, income: s.totalIncome, expenses: s.totalExpenses, savingsRate: s.savingsRate, savingsBalance: s.savingsBalance, assetBasis: s.assetBasis }))
    .sort((a, b) => a.m.localeCompare(b.m))
  if (!snapshots.length) {
    snapshots = [{ m: nowMonth, netWorth, income: monthlyIncome, expenses: thisMonth.spending, savingsRate: thisMonth.kept }]
  }

  const profile = {
    name: 'Ahmed',
    currency: p.currency || 'SAR',
    salary: p.salary || 0,
    monthlyIncome, // salary + recurring income entries; matches cashflow.income so the save budget agrees with Home
    payday: p.payday || 27,
    split: p.split || { save: 70, live: 30 },
    pactStart: p.pactStart || '2024-10',
    pactEnd: p.pactEnd || '2027-10',
    categoryBudgets: p.categoryBudgets || {},
    netWorth,
  }

  const meetings = (raw.meetings || [])
    .map((m) => ({
      id: m.id,
      date: m.date,
      title: m.title || (m.summary || '').slice(0, 48) || 'Note',
      summary: m.summary || '',
      body: m.body || '',
    }))
    .sort(byDateDesc)

  const memory = (raw.memory || []).map((m) => ({
    id: m.id, section: m.section, scope: m.scope, private: !!m.private, body: m.body || '',
  }))

  const wishlist = (raw.wishlist || []).map((w) => ({ id: w.id, name: w.name, amount: w.amount }))
  const upcoming = (raw.upcoming || [])
    .map((u) => ({ id: u.id, name: u.name, amount: u.amount, date: u.dueDate }))
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''))

  return {
    profile, txns, goals, assets, portfolios, bills, income, wishlist, upcoming,
    snapshots, thisMonth, cashflow, cycleTxns, meetings, memory, netWorth, now: nowMonth,
  }
}

const EMPTY = {
  profile: null, transactions: [], bills: [], income: [], goals: [], assets: [], portfolios: [],
  wishlist: [], upcoming: [], snapshots: [], meetings: [], memory: [], entries: [],
}

const localDay = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
export function useKeelaData(enabled = true) {
  const [day, setDay] = useState(localDay)
  useEffect(() => {
    const refresh = () => setDay(localDay())
    const timer = setInterval(refresh, 60000)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh) }
  }, [])
  const [raw, setRaw] = useState(() => DEMO ? { ...demoRaw } : EMPTY)
  const [pending, setPending] = useState(true)
  const [error, setError] = useState(null)
  const [offline, setOffline] = useState(!navigator.onLine)
  const [retryKey, setRetryKey] = useState(0)
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine)
    window.addEventListener('online', update); window.addEventListener('offline', update)
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update) }
  }, [])
  useEffect(() => {
    if (DEMO) {
      const update = () => setRaw({ ...demoRaw })
      window.addEventListener('keela:demo-change', update)
      return () => window.removeEventListener('keela:demo-change', update)
    }
    if (!enabled) { setRaw(EMPTY); return }
    let active = true
    const waiting = new Set(['profile', 'transactions', 'bills', 'income', 'goals', 'assets', 'portfolios', 'wishlist', 'upcoming', 'snapshots', 'meetings', 'memory', 'entries'])
    setPending(true); setError(null)
    const finish = key => { waiting.delete(key); if (!waiting.size && active) setPending(false) }
    const merge = (key, value) => { if (active) { setRaw(r => ({ ...r, [key]: value })); finish(key) } }
    const fail = key => () => { if (active) { setError('Some saved data could not be loaded. Reconnect or retry before making changes.'); finish(key) } }
    const subCol = (path, key = path) => onSnapshot(collection(db, path), s => merge(key, s.docs.map(d => ({ id: d.id, ...d.data() }))), fail(key))
    const unsubs = [
      onSnapshot(doc(db, 'profile', 'main'), s => {
        if (!s.exists() && active) setError('Your profile is unavailable. Reconnect and retry.')
        merge('profile', s.exists() ? { id: s.id, ...s.data() } : null)
      }, fail('profile')),
      subCol('transactions'), subCol('bills'), subCol('income'), subCol('goals'), subCol('assets'), subCol('portfolios'),
      subCol('wishlist'), subCol('upcomingExpenses', 'upcoming'), subCol('snapshots'), subCol('meetings'), subCol('memory'),
      onSnapshot(collectionGroup(db, 'entries'), s => merge('entries', s.docs.map(d => ({ path: d.ref.path, ...d.data() }))), fail('entries')),
    ]
    return () => { active = false; unsubs.forEach(u => u()) }
  }, [enabled, retryKey])
  const data = useMemo(() => buildData(raw, new Date(day + "T12:00:00")), [raw, day])
  return { data, loading: !DEMO && enabled && pending && !error, error, offline, retry: () => setRetryKey(k => k + 1) }
}
