// Tests for core.js with fake AI answers (no API calls). Run: node tests/test_core.js
const fs = require('fs'); const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../agent/core.js'), 'utf8');
const T = new Function(src + '\nreturn { splitWork, applySorting, groupChasers, applyDrafts, plannedChanges, buildSummary, scorecard, checkDraft, forPrompt, draftInput };')();
const data = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/mock_inboxes.json'), 'utf8'));
let pass = 0, fail = 0;
const check = (name, cond, info = '') => { if (cond) pass++; else { fail++; console.log('FAIL', name, info); } };

const { merged, decided, forAI, duplicates } = T.splitWork(data.emails);
console.log(`merged ${merged.length}, rules settled ${decided.length}, to AI ${forAI.length}, duplicates ${duplicates}`);
check('one duplicate merged', duplicates === 1 && merged.length === 60);
const ph = merged.find(m => m.id === 'C10');
check('duplicate shows both accounts', ph.accounts.join() === 'consulting,shop');
check('duplicate replies from the account that knows the sender', ph.reply_from === 'shop' && ph.reply_copy_id === 'S07');
check('rules never touch spam folder', decided.every(m => m.folder === 'inbox'));
check('rules: newsletter asking for a reply is junk', decided.find(m => m.id === 'P14')?.category === 'junk');
check('rules: replied thread is FYI', decided.find(m => m.id === 'C14')?.category === 'fyi');
check('rules: OTP is junk', decided.find(m => m.id === 'P06')?.category === 'junk');
check('real bank mail in spam knows sender is also in inbox', merged.find(m => m.id === 'P20').sender_also_in_inbox === true);
check('prompt never carries the answer key', forAI.map(T.forPrompt).every(p => !('expected' in p) && !('trap' in p)));

// perfect fake AI: answers from the key, to test the plumbing end to end
const key = new Map(data.emails.map(e => [e.id, e.expected]));
const perfect = JSON.stringify(forAI.map(m => ({ id: m.id, category: key.get(m.id), why: 'test' })));
let { sorted, guards } = T.applySorting(forAI, perfect);
let items = T.groupChasers([...decided, ...sorted]);
const meera = items.filter(m => m.from_email === 'meera@brightloom.example');
check('chaser grouped: one main, one covered', meera.filter(m => !m.covered_by).length === 1 && meera.filter(m => m.covered_by).length === 1);
check('chaser main is the account she knows (consulting)', meera.find(m => !m.covered_by).id === 'C02');
const sc = T.scorecard(items, data.emails);
check('perfect AI scores 60/60', sc.correct === 60, JSON.stringify(sc.wrong));

// bad AI: tries to bin a known sender, drops one answer, invents a price in a draft
const bad = JSON.parse(perfect).map(x => x.id === 'P01' ? { ...x, category: 'junk' } : x).filter(x => x.id !== 'P05');
({ sorted, guards } = T.applySorting(forAI, JSON.stringify(bad)));
check('guard: known sender never binned', sorted.find(m => m.id === 'P01').category === 'fyi');
check('guard: missing answer -> FYI, not junk', sorted.find(m => m.id === 'P05').category === 'fyi');
check('guards logged', guards.length === 2, JSON.stringify(guards));

items = T.groupChasers([...decided, ...T.applySorting(forAI, perfect).sorted]);
const replies = items.filter(m => m.category === 'reply' && !m.covered_by);
const drafts = replies.map(m => ({ id: m.id, draft: m.id === 'S02' ? 'Hi Pooja,\nYes! 60 boxes by 20 Dec is doable at Rs 450 per box.\nRiya' : `Hi there,\nThanks for writing, I'll get back to you on this shortly with details.\nRiya` }));
const drafted = T.applyDrafts(replies, '```json\n' + JSON.stringify(drafts) + '\n```', data.accounts);
const pooja = drafted.find(m => m.id === 'S02');
check('draft check: invented price held back', pooja.draft_held && /450/.test(pooja.draft_problem), pooja.draft_problem);
check('draft check: numbers from the email allowed', T.checkDraft({ subject: '', body: 'by 20 Dec, 60 boxes', from_name: '' }, 'Yes, 60 boxes by 20 Dec works. [price per box]').ok);
check('draft check: placeholders ignored', T.checkDraft({ subject: '', body: 'hello', from_name: '' }, 'Thanks, the cost is [amount, e.g. 5000] for you.').ok);
check('fenced JSON parsed', drafted.filter(m => !m.draft_held).length === replies.length - 1);

// owner confirms one scam
const all = items.map(m => drafted.find(d => d.id === m.id) || m);
const run1 = T.plannedChanges(all, []);
check('run 1 moves nothing to spam', run1.changes.every(c => c.change !== 'move to spam'));
check('run 1 never sends or deletes', run1.changes.every(c => ['add label', 'star', 'save draft', 'move to spam'].includes(c.change)));
const run2 = T.plannedChanges(all, [{ email_id: 'P03', label: 'Confirm-Scam' }]);
check('run 2 moves only the confirmed scam', run2.moved.join() === 'P03' && run2.changes.filter(c => c.change === 'move to spam').length === 1);
check('one draft per reply thread', run1.changes.filter(c => c.change === 'save draft').length === replies.length);
check('duplicate labelled in both accounts', run1.changes.filter(c => (c.email_id === 'C10' || c.email_id === 'S07') && c.change === 'add label').length === 2);
check('drafts saved in the right account', run1.changes.find(c => c.change === 'save draft' && c.email_id === 'S07')?.account === 'shop');

const s1 = T.buildSummary(all, { now: data.run_time, accounts: data.accounts, total: data.emails.length, byRule: decided.length, byAI: forAI.length, moved: [] });
const s2 = T.buildSummary(all, { now: data.run_time, accounts: data.accounts, total: data.emails.length, byRule: decided.length, byAI: forAI.length, moved: run2.moved });
console.log('summary run 1', s1.counts); console.log('summary run 2', s2.counts);
check('summary: 17 reply threads (18 emails, Meera merged)', s1.counts.reply === 17);
check('summary: scam leaves waiting list after confirm', s2.counts.scams_waiting === s1.counts.scams_waiting - 1 && s2.counts.moved_to_spam === 1);
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
