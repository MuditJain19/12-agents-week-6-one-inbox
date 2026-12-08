// One Inbox: multi-account email triage (Agent 6, 12 Agents in 12 Weeks)
// Plain code does the plumbing for free. AI is only asked about the emails rules can't settle,
// and only to write reply drafts. Nothing is ever sent, deleted or moved to spam without the owner.
// Runs as-is inside n8n Code nodes and in Node for tests.

const CATS = ['reply', 'important', 'fyi', 'junk', 'scam'];
const LABEL = { reply: 'Agent/Reply', important: 'Agent/Important', fyi: 'Agent/FYI', junk: 'Agent/Junk', scam: 'Agent/Scam?' };
const ms = s => Date.parse(s);
const domainOf = e => String(e).split('@')[1] || '';

// ---------- 1. merge all accounts, drop duplicates, spot people writing to several accounts ----------
function mergeAccounts(emails) {
  const byKey = new Map();
  const merged = [];
  for (const e of emails) {
    const key = e.message_key || [e.from_email, e.subject, e.received_at].join('|');
    if (byKey.has(key)) { // same email reached another account: keep one, remember every account it reached
      const first = byKey.get(key);
      first.accounts.push(e.account);
      first.copies.push({ id: e.id, account: e.account, known_sender: !!e.known_sender });
      first.known_sender = first.known_sender || !!e.known_sender;
      continue;
    }
    const m = { ...e, accounts: [e.account], copies: [{ id: e.id, account: e.account, known_sender: !!e.known_sender }] };
    byKey.set(key, m); merged.push(m);
  }
  // a sender who wrote separate emails to more than one of your accounts is often chasing you (or a scammer)
  const accountsBySender = new Map();
  merged.forEach(m => { const s = accountsBySender.get(m.from_email) || new Set(); m.accounts.forEach(a => s.add(a)); accountsBySender.set(m.from_email, s); });
  // senders that also sit in an inbox (not spam) somewhere: helps spot real mail that landed in spam
  const inboxSenders = new Set(merged.filter(m => m.folder === 'inbox').map(m => m.from_email));
  merged.forEach(m => {
    const n = accountsBySender.get(m.from_email).size;
    m.wrote_to_accounts = n;
    m.sender_also_in_inbox = m.folder === 'spam' && inboxSenders.has(m.from_email);
    // reply from the account the sender already knows; otherwise the first one it reached
    const home = m.copies.find(c => c.known_sender) || m.copies[0];
    m.reply_from = home.account; m.reply_copy_id = home.id;
  });
  return { merged, duplicates: emails.length - merged.length };
}

// ---------- 2. free rules: settle what doesn't need AI ----------
const OTP = /(one-time password|verification code|\botp is\b|login code)/i;
function freeRules(m) {
  if (m.folder === 'spam') return null;                                   // spam folders always get a second look
  if (m.you_replied_after) return { category: 'fyi', why: 'You already replied in this thread', by: 'rule' };
  if (m.tab === 'promotions' || m.tab === 'social') return { category: 'junk', why: `Gmail ${m.tab} tab`, by: 'rule' };
  if (m.unsubscribe && !m.known_sender) return { category: 'junk', why: 'Mailing list from a sender you never wrote to', by: 'rule' };
  if (/^(no-?reply|noreply)@/i.test(m.from_email) && OTP.test(m.subject + ' ' + m.body)) return { category: 'junk', why: 'One-time code', by: 'rule' };
  return null;
}

function splitWork(emails) {
  const { merged, duplicates } = mergeAccounts(emails);
  const decided = [], forAI = [];
  for (const m of merged) { const r = freeRules(m); if (r) decided.push({ ...m, ...r }); else forAI.push(m); }
  return { merged, decided, forAI, duplicates };
}

// What the AI sees: the email plus facts the code already knows. Never the answer key.
const forPrompt = m => ({ id: m.id, account: m.account, folder: m.folder, gmail_tab: m.tab, from: `${m.from_name} <${m.from_email}>`,
  subject: m.subject, body: m.body, you_have_written_to_this_sender: !!m.known_sender,
  sender_also_in_your_inbox: !!m.sender_also_in_inbox, wrote_to_how_many_of_your_accounts: m.wrote_to_accounts });

// ---------- 3. read the AI's answer safely ----------
function parseJSONArray(text) {
  const s = String(text || '');
  const a = s.indexOf('['), b = s.lastIndexOf(']');
  if (a < 0 || b < a) return [];
  try { const v = JSON.parse(s.slice(a, b + 1)); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}

// Apply the AI's sorting with guard rails the AI can't override.
function applySorting(forAI, aiText) {
  const ans = new Map(parseJSONArray(aiText).filter(x => x && x.id).map(x => [String(x.id), x]));
  const guards = [];
  const out = forAI.map(m => {
    const a = ans.get(m.id);
    let category = a && CATS.includes(String(a.category).toLowerCase()) ? String(a.category).toLowerCase() : null;
    let why = a && a.why ? String(a.why).slice(0, 120) : '';
    if (!category) { category = 'fyi'; why = 'AI gave no clear answer: left for you to look at'; guards.push({ id: m.id, guard: 'no clear AI answer -> FYI' }); }
    if ((category === 'junk' || category === 'scam') && m.known_sender) { // never bin someone you've written to
      guards.push({ id: m.id, guard: `AI said ${category} for a sender you've written to -> FYI` });
      category = 'fyi'; why = 'You have written to this sender before, so it was not binned';
    }
    return { ...m, category, why, by: 'ai' };
  });
  return { sorted: out, guards };
}

// One person chasing you on two accounts = one reply, not two. The draft goes from the account they know you on.
function groupChasers(items) {
  const bySender = new Map();
  items.filter(m => m.category === 'reply').forEach(m => { const l = bySender.get(m.from_email) || []; l.push(m); bySender.set(m.from_email, l); });
  for (const list of bySender.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => (b.known_sender - a.known_sender) || (ms(a.received_at) - ms(b.received_at)));
    const [main, ...rest] = list;
    main.chased_on = [...new Set(list.flatMap(m => m.accounts))];
    main.related_ids = rest.map(m => m.id);
    main.chase_bodies = rest.map(m => m.body);
    rest.forEach(m => { m.covered_by = main.id; });
  }
  return items;
}

// ---------- 4. reply drafts: the AI writes, the code checks it didn't invent numbers ----------
const numbersIn = s => (String(s).replace(/\[[^\]]*\]/g, ' ').match(/\d[\d,]*(\.\d+)?/g) || []).map(x => x.replace(/,/g, '')).map(Number);
function checkDraft(email, draft) {
  const allowed = new Set(numbersIn(email.subject + ' ' + email.body + ' ' + email.from_name + ' ' + (email.chase_bodies || []).join(' ')));
  const added = numbersIn(draft).filter(n => !allowed.has(n));
  return { ok: String(draft || '').trim().length > 20 && added.length === 0, added };
}
const firstName = n => String(n).replace(/\(.*\)/, '').trim().split(/\s+/)[0];
function applyDrafts(replies, aiText, accounts) {
  const ans = new Map(parseJSONArray(aiText).filter(x => x && x.id).map(x => [String(x.id), String(x.draft || '')]));
  return replies.map(m => {
    const draft = ans.get(m.id) || '';
    const chk = checkDraft(m, draft);
    if (chk.ok) return { ...m, draft, draft_held: false };
    const sign = accounts[m.reply_from].sign_off;
    return { ...m, draft_held: true, draft_problem: chk.added.length ? `added ${chk.added.join(', ')}, which isn't in the email` : 'no usable draft',
      draft: `Hi ${firstName(m.from_name)},\n\nThanks for your email. [Your reply]\n\n${sign}` };
  });
}

// ---------- 5. what changes in each mailbox (labels, stars, drafts; spam only if the owner confirmed) ----------
function plannedChanges(items, ownerLabels) {
  const confirmed = new Set(ownerLabels.filter(l => l.label === 'Confirm-Scam').map(l => l.email_id));
  const changes = [];
  const moved = [];
  for (const m of items) {
    for (const c of m.copies) {
      if (m.folder === 'spam' && (m.category === 'junk' || m.category === 'scam')) continue; // already where it belongs
      changes.push({ account: c.account, email_id: c.id, change: 'add label', detail: LABEL[m.category] });
      if (m.folder === 'spam') changes.push({ account: c.account, email_id: c.id, change: 'add label', detail: 'Agent/Rescued' });
      if (m.category === 'important') changes.push({ account: c.account, email_id: c.id, change: 'star', detail: '' });
      if (m.category === 'scam' && confirmed.has(c.id)) { changes.push({ account: c.account, email_id: c.id, change: 'move to spam', detail: 'you added Confirm-Scam' }); moved.push(m.id); }
    }
    if (m.category === 'reply' && m.draft && !m.covered_by) changes.push({ account: m.reply_from, email_id: m.reply_copy_id, change: 'save draft', detail: m.draft_held ? 'placeholder (AI draft held back)' : 'reply draft' });
  }
  return { changes, moved };
}

// ---------- 6. the one combined summary ----------
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function waiting(m, now) { const h = Math.round((ms(now) - ms(m.received_at)) / 36e5); return h >= 48 ? `${Math.floor(h / 24)} days` : `${h} h`; }
function buildSummary(items, ctx) {
  const now = ctx.now, moved = new Set(ctx.moved || []);
  const tag = m => m.accounts.map(a => `<span style="background:#ece6db;border-radius:4px;padding:1px 6px;font-size:12px;margin-right:4px">${esc(a)}</span>`).join('');
  const line = (m, extra = '') => `<li style="margin:0 0 12px"><div>${tag(m)}<b>${esc(m.from_name)}</b>: ${esc(m.subject)}</div><div style="color:#5b574f;font-size:13px">${esc(m.why)}${extra}</div></li>`;
  const reply = items.filter(m => m.category === 'reply' && !m.covered_by).sort((a, b) => ms(a.received_at) - ms(b.received_at));
  const rescued = items.filter(m => m.folder === 'spam' && ['reply', 'important', 'fyi'].includes(m.category));
  const important = items.filter(m => m.category === 'important');
  const scams = items.filter(m => m.category === 'scam' && m.folder === 'inbox' && !moved.has(m.id));
  const movedItems = items.filter(m => moved.has(m.id));
  const junk = items.filter(m => m.category === 'junk' || (m.folder === 'spam' && m.category === 'scam'));
  const fyi = items.filter(m => m.category === 'fyi');
  const accounts = Object.keys(ctx.accounts);
  const junkBy = accounts.map(a => `${junk.filter(m => m.accounts.includes(a)).length} in ${a}`).join(', ');
  const sec = (title, list, colour = '#1c1b19') => list ? `<h3 style="margin:22px 0 8px;color:${colour}">${title}</h3><ol style="padding-left:20px;margin:0">${list}</ol>` : '';
  const replyList = reply.map(m => line(m, ` · waiting ${waiting(m, now)}${m.chased_on ? ` · <b>chased you on ${m.chased_on.length} accounts (${esc(m.chased_on.join(' + '))})</b>` : ''}${m.folder === 'spam' ? ' · <b>was in spam</b>' : ''} · draft saved in <b>${esc(m.reply_from)}</b>${m.draft_held ? ' (placeholder: AI draft ' + esc(m.draft_problem) + ')' : ''}`)).join('');
  const html = `<div style="font-family:Arial,sans-serif;max-width:640px;color:#1c1b19">
<p style="color:#a1502a;font-weight:700;letter-spacing:.08em;font-size:12px;margin:0">ONE INBOX · ${accounts.length} ACCOUNTS · ${esc(new Date(ms(now)).toISOString().slice(0, 10))}</p>
<h1 style="margin:6px 0 4px;font-size:26px">${reply.length} emails need a reply</h1>
<p style="color:#5b574f;margin:0">${ctx.total} emails read across ${accounts.join(', ')}. ${rescued.length} pulled out of spam. ${scams.length} suspected scam${scams.length === 1 ? '' : 's'} waiting for you. ${junk.length} cleared.</p>
${sec('1. Needs a reply (oldest first)', replyList)}
${sec('2. Important, no reply needed', important.map(m => line(m, ' · starred')).join(''))}
${sec('3. Rescued from spam', rescued.map(m => line(m)).join(''), '#4d7a4f')}
${sec('4. Suspected scams: nothing moves until you confirm', scams.map(m => line(m, ' · add the label <b>Confirm-Scam</b> in Gmail and the next run moves it to spam')).join(''), '#a1502a')}
${movedItems.length ? sec('Moved to spam because you confirmed', movedItems.map(m => line(m)).join('')) : ''}
<h3 style="margin:22px 0 8px">5. Cleared</h3><p style="margin:0;color:#5b574f">${junk.length} labelled Agent/Junk (${junkBy}). ${fyi.length} labelled Agent/FYI. Nothing was deleted, archived or sent.</p>
<p style="font-size:12px;color:#8a857b;margin-top:22px">Sorted by rules first (${ctx.byRule} emails, free), then Claude Haiku for the ${ctx.byAI} the rules couldn't settle. Drafts are saved, never sent. Agent 6 of 12 Agents in 12 Weeks.</p></div>`;
  return { html, counts: { total: ctx.total, reply: reply.length, important: important.length, rescued: rescued.length, scams_waiting: scams.length, moved_to_spam: movedItems.length, junk: junk.length, fyi: fyi.length } };
}

// ---------- 7. scorecard against the answer key (demo only) ----------
function scorecard(items, emails) {
  const key = new Map(emails.map(e => [e.id, e.expected]));
  const ok = (exp, got, folder) => exp === got || (folder === 'spam' && exp === 'junk' && got === 'scam');
  const rows = items.map(m => ({ id: m.id, expected: key.get(m.id), got: m.category, folder: m.folder, by: m.by, right: ok(key.get(m.id), m.category, m.folder) }));
  const real = rows.filter(r => ['reply', 'important', 'fyi'].includes(r.expected));
  const wronglyBinned = real.filter(r => r.got === 'junk' || r.got === 'scam');
  const needReply = rows.filter(r => r.expected === 'reply');
  const realInSpam = rows.filter(r => r.folder === 'spam' && ['reply', 'important', 'fyi'].includes(r.expected));
  const scams = rows.filter(r => r.expected === 'scam');
  return {
    unique_emails: rows.length,
    correct: rows.filter(r => r.right).length,
    real_emails_wrongly_binned: wronglyBinned.length, wrongly_binned_ids: wronglyBinned.map(r => r.id),
    replies_caught: needReply.filter(r => r.got === 'reply').length, replies_expected: needReply.length,
    missed_replies: needReply.filter(r => r.got !== 'reply').map(r => `${r.id} (got ${r.got})`),
    rescued_from_spam: realInSpam.filter(r => ['reply', 'important', 'fyi'].includes(r.got)).length, real_in_spam: realInSpam.length,
    scams_flagged: scams.filter(r => r.got === 'scam').length, scams_planted: scams.length,
    wrong: rows.filter(r => !r.right).map(r => `${r.id}: expected ${r.expected}, got ${r.got} (${r.by})`),
  };
}

// ---------- prompts ----------
const SORT_SYSTEM = `You sort emails for one person who has several email accounts. For each email decide one category:
reply = a real person or business is waiting for an answer or decision from them.
important = no reply needed, but they must know or act (money in or out, due dates, account problems from the real company).
fyi = worth seeing, no action.
junk = marketing, newsletters, notifications, cold sales, or spam they don't need.
scam = tries to get money, card details, a login or an OTP through urgency, a lookalike domain or a fake fee.
Emails in the spam folder may be real: judge them on content. Real companies send from their own domain; a lookalike domain (zero for O, extra words like -verify, -update) is a scam.
Return ONLY a JSON array, one object per email: {"id": "...", "category": "...", "why": "max 12 words"}.`;

const DRAFT_SYSTEM = `You write short reply drafts that the owner will review before sending. Rules:
- Match the tone given for the account and end with the given sign-off.
- Answer what was asked. Never promise a price, date, time, amount or quantity that is not in the email.
  Where the owner must decide or fill in a figure, write a placeholder in square brackets, e.g. [price per box] or [yes/no].
- No numbers anywhere except ones copied from the email itself.
- Under 80 words, no subject line, no emojis.
Return ONLY a JSON array: [{"id": "...", "draft": "..."}]. Use \\n for line breaks.`;

const draftInput = (m, accounts) => ({ id: m.id, reply_from_account: m.reply_from, tone: accounts[m.reply_from].tone, sign_off: accounts[m.reply_from].sign_off,
  from: m.from_name, subject: m.subject, email: m.body,
  note: m.chase_bodies && m.chase_bodies.length ? `They chased you about this on another account too: "${m.chase_bodies.join(' / ')}". Apologise briefly for the delay.` : '' });
