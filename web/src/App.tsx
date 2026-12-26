import { useCallback, useEffect, useRef, useState } from 'react';
import { type Address, type Hex, isAddress, isAddressEqual } from 'viem';

import * as chain from './chain.js';
import { type Field, type FieldName, type Loan, mode, type Sent, Status } from './chain.js';

type Viewer = 'lender' | 'borrower' | 'public';
type Values = Record<string, bigint | boolean>; // keyed by `${viewer}:${handle}`

const money = (v: bigint) => (Number(v) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 });
const short = (hex: string) => `${hex.slice(0, 6)}…${hex.slice(-4)}`;
const when = (seconds: bigint) =>
  new Date(Number(seconds) * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const spentKey = (loan: Loan) => `spent:${chain.covenant}:${loan.id}`;

/** Turns a wallet, contract or SDK error into one readable sentence. */
function explain(e: unknown): string {
  let text = '';
  for (let x = e as { name?: string; shortMessage?: string; message?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) {
    text += ` ${x.shortMessage ?? x.message ?? ''}`;
  }
  if (/not authorized/i.test(text)) return 'Refused: this account has no permission to decrypt that value.';
  if (/same as current address|use the current user address|not been authorized/i.test(text)) {
    return 'Your wallet is on a different account from the one that started this step. Switch back to it in your wallet, then try again.';
  }
  if (/user rejected|denied/i.test(text)) return 'You cancelled the request in your wallet. Nothing was changed.';
  if (/BalanceAccessNotGranted/.test(text)) return 'The balance changed after access was granted. Try again to grant access to the new balance.';
  if (/insufficient funds/i.test(text)) return 'This wallet has no test BNB for gas. Get some from a BSC testnet faucet, then try again.';
  if (/fetch|network request|timed? ?out/i.test(text)) return 'The network did not answer. Check that it is running, then try again.';
  return text.trim().split('\n')[0]!.slice(0, 220) || 'Something went wrong. Try again.';
}

const STEPS = ['Propose', 'Accept', 'First check', 'Cash falls', 'Second check', 'Result'];

function stepIndex(loan: Loan | undefined, spent: boolean) {
  if (!loan) return 0;
  if (loan.status === Status.Proposed) return 1;
  if (loan.status >= Status.Frozen || loan.checkCount >= 2) return loan.status === Status.CheckOpen ? 4 : 5;
  if (loan.checkCount === 0 || loan.status === Status.CheckOpen) return 2;
  return spent ? 4 : 3;
}

const ROWS: { name: FieldName; label: string; note: string }[] = [
  { name: 'floor', label: 'Cash floor', note: 'The minimum the borrower must hold' },
  { name: 'tranche', label: 'Next tranche', note: 'Paid out after each passed check' },
  { name: 'remaining', label: 'Undrawn loan money', note: 'Held by the contract' },
  { name: 'cash', label: 'Borrower’s cash now', note: 'Their confidential token balance' },
  { name: 'passed', label: 'Last check', note: 'Pass or fail' },
  { name: 'disclosed', label: 'Balance shown to the lender', note: 'Only filled in after a fail' },
];

function show(name: FieldName, value: bigint | boolean, passed: bigint | boolean | undefined) {
  if (typeof value === 'boolean') return value ? 'Passed' : 'Failed';
  if (name === 'disclosed' && passed === true) return 'Nothing';
  return money(value);
}

function Cell({ viewer, name, field, value, passed, label }: {
  viewer: Viewer; name: FieldName; field?: Field; value?: bigint | boolean; passed?: bigint | boolean; label: string;
}) {
  if (!field) return <td data-viewer={label}><span className="blank">Not yet</span></td>;
  if (value !== undefined) {
    return (
      <td data-viewer={label}>
        {/* The key replays the reveal whenever the underlying ciphertext changes. */}
        <span key={field.handle} className={`value ${value === false ? 'failed' : ''} ${name === 'disclosed' && passed === false ? 'failed' : ''}`}>
          {show(name, value, passed)}
        </span>
      </td>
    );
  }
  const can = field.can[viewer];
  return (
    <td data-viewer={label}>
      <span className="redacted" title={field.handle}>
        <span className="sr">{can ? 'Encrypted, can be unlocked by this party. ' : 'Hidden. '}Ciphertext </span>
        {short(field.handle)}
      </span>
      {can && <span className="hint">Can unlock</span>}
    </td>
  );
}

export function App() {
  const [who, setWho] = useState<{ lender?: Address; borrower?: Address; outsider?: Address }>({});
  const [wallet, setWallet] = useState<Address>();
  const [wallets, setWallets] = useState<chain.BrowserWallet[]>([]);
  const [loan, setLoan] = useState<Loan>();
  const [values, setValues] = useState<Values>({});
  const [sent, setSent] = useState<Sent[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [probe, setProbe] = useState('');
  const [spent, setSpent] = useState(false);
  const [borrowerInput, setBorrowerInput] = useState('');
  const [starting, setStarting] = useState(false); // The new-loan form is open over the current loan.
  const [ready, setReady] = useState(false);
  const working = useRef(false);

  const decryptFor = useCallback(async (l: Loan, viewer: chain.Party) => {
    const fields = Object.values(l.fields).filter((f) => f.can[viewer]);
    if (!fields.length) return;
    const clear = await chain.decrypt(l[viewer], fields);
    setValues((old) => ({ ...old, ...Object.fromEntries(fields.map((f) => [`${viewer}:${f.handle}`, clear[f.handle]!])) }));
  }, []);

  const refresh = useCallback(async (id: bigint) => {
    const next = await chain.loadLoan(id);
    if (!next) throw new Error(`Loan ${id} does not exist.`);
    if (mode === 'local') await Promise.all([decryptFor(next, 'lender'), decryptFor(next, 'borrower')]);
    setSpent(localStorage.getItem(spentKey(next)) === 'yes');
    setLoan(next);
    history.replaceState(null, '', `?loan=${id}`);
    return next;
  }, [decryptFor]);

  /** Runs one user action at a time and reports progress and errors in one place. */
  const run = async (action: (p: chain.Progress) => Promise<unknown>) => {
    if (working.current) return;
    working.current = true;
    setError('');
    setBusy('Starting');
    try {
      await action({ onStep: setBusy, onSent: (tx) => setSent((s) => [tx, ...s]) });
    } catch (e) {
      console.error(e);
      setError(explain(e));
    } finally {
      working.current = false;
      setBusy('');
    }
  };

  useEffect(() => {
    void (async () => {
      try {
        if (mode === 'local') setWho(await chain.localAccounts());
        if (chain.covenant) {
          const asked = new URLSearchParams(location.search).get('loan');
          const latest = await chain.loanCount();
          const id = asked && /^\d+$/.test(asked) && BigInt(asked) <= latest ? BigInt(asked) : latest;
          if (id > 0n) await refresh(id);
        }
      } catch (e) {
        console.error(e);
        setError(explain(e));
      } finally {
        setReady(true);
      }
    })();
    return mode === 'local' ? undefined : chain.watchWallets(setWallets);
  }, [refresh]);

  const lender = loan?.lender ?? who.lender;
  const borrower = loan?.borrower ?? who.borrower;
  const step = stepIndex(loan, spent);
  const val = (viewer: Viewer, name: FieldName) => {
    const f = loan?.fields[name];
    return f && values[`${viewer}:${f.handle}`];
  };
  const passed = val('lender', 'passed') ?? val('borrower', 'passed');

  /** On testnet each step must come from the right wallet account. Locally the page acts for everyone. */
  const acting = (role: chain.Party) => mode === 'local' || (!!wallet && !!loan && isAddressEqual(wallet, loan[role]));

  /** No balance handle means the account has never held the token. A handle says nothing about how much it holds. */
  const neverFunded = mode === 'testnet' && !!loan && !loan.fields.cash;

  const newLoan = () =>
    run(async (p) => {
      const from = mode === 'local' ? who.lender! : wallet!;
      const to = mode === 'local' ? who.borrower! : (borrowerInput as Address);
      if (mode === 'local') await chain.topUp(to, p);
      await refresh(await chain.propose(from, to, p));
      setStarting(false);
      setProbe('');
    });
  const act = (fn: (l: Loan, p: chain.Progress) => Promise<unknown>) => () =>
    run(async (p) => {
      await fn(loan!, p);
      await refresh(loan!.id);
    });

  const tryAsOutsider = async () => {
    const field = loan?.fields.floor;
    const account = mode === 'local' ? who.outsider : wallet;
    if (!field || !account) return;
    setProbe('Asking for the cash floor…');
    try {
      const got = await chain.decrypt(account, [field]);
      setProbe(`Unexpected: the floor was readable (${String(got[field.handle])}).`);
    } catch (e) {
      setProbe(explain(e));
    }
  };

  const isOutsider = mode === 'local' || (!!wallet && !!loan && !isAddressEqual(wallet, loan.lender) && !isAddressEqual(wallet, loan.borrower));
  const walletRole = !loan || !wallet ? 'connected' : isAddressEqual(wallet, loan.lender) ? `the lender of loan ${loan.id}` : isAddressEqual(wallet, loan.borrower) ? `the borrower of loan ${loan.id}` : `not part of loan ${loan.id}`;
  const deadlineMissed = loan?.status === Status.CheckOpen && loan.now > loan.deadline;
  const viewers: { id: Viewer; title: string; address?: Address }[] = [
    { id: 'lender', title: 'Lender', address: lender },
    { id: 'borrower', title: 'Borrower', address: borrower },
    { id: 'public', title: 'Everyone else' },
  ];

  return (
    <main>
      <p className={`mode ${mode}`}>
        {mode === 'local' ? (
          <><strong>Local simulation.</strong> Encryption is mocked on this computer and the money is fake. The contract and access rules are the real ones.</>
        ) : (
          <><strong>BSC testnet.</strong> Encryption is real. The money is test money with no value.</>
        )}
      </p>

      <header>
        <h1>Prove you hold enough cash without showing how much</h1>
        <p>A lender pays out a loan in tranches, but only while the borrower holds a minimum amount of cash. The contract checks this on encrypted numbers.</p>
      </header>

      {!chain.covenant ? (
        <section className="now"><h2>Not deployed yet</h2><p>The contract is not on BSC testnet yet. To try the demo now, run <code>npm run demo</code> locally.</p></section>
      ) : (
        <>
          <ol className="steps" aria-label="Progress">
            {STEPS.map((s, i) => (
              <li key={s} aria-current={i === step ? 'step' : undefined} className={i < step ? 'done' : ''}>{s}</li>
            ))}
          </ol>

          <section className="now" aria-live="polite">
            {NowPanel()}
            {ready && wallet && <p className="account note">Your wallet is on <code>{short(wallet)}</code>, {walletRole}.</p>}
            {ready && loan && step < 5 && !starting && (mode === 'local' || wallet) && (
              <button className="secondary small other" disabled={!!busy} onClick={() => setStarting(true)}>Start another loan</button>
            )}
            {busy && <p className="busy" role="status"><span className="spinner" aria-hidden="true" />{busy}</p>}
            {error && <p className="error" role="alert">{error}</p>}
          </section>

          <section className="sheet" aria-labelledby="sheet-title">
            <h2 id="sheet-title">Who can see what{loan ? `, loan ${loan.id}` : ''}</h2>
            <table>
              <thead>
                <tr>
                  <th scope="col"><span className="sr">Fact</span></th>
                  {viewers.map((v) => (
                    <th scope="col" key={v.id}>
                      {v.title}
                      {v.address && <span className="addr">{short(v.address)}</span>}
                      {mode === 'testnet' && wallet && v.address && isAddressEqual(wallet, v.address) && loan && v.id !== 'public' && (
                        <button className="small" disabled={!!busy} onClick={() => run((p) => { p.onStep('Unlocking your view. Sign the request in your wallet.'); return decryptFor(loan, v.id as chain.Party); })}>
                          Unlock my view
                        </button>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ROWS.map((row) => (
                  <tr key={row.name}>
                    <th scope="row">{row.label}<span className="note">{row.note}</span></th>
                    {viewers.map((v) => (
                      <Cell key={v.id} viewer={v.id} label={v.title} name={row.name} field={loan?.fields[row.name]} value={val(v.id, row.name)} passed={val(v.id, 'passed')} />
                    ))}
                  </tr>
                ))}
                <tr>
                  <th scope="row">Status and dates<span className="note">Public by design</span></th>
                  {viewers.map((v) => <td key={v.id} data-viewer={v.title}><PublicFacts loan={loan} /></td>)}
                </tr>
              </tbody>
            </table>
            <p className="legend">
              <span className="redacted sample">0x…</span> {mode === 'local' ? 'is the value’s reference on the local chain. On testnet it points to a real ciphertext.' : 'is the ciphertext’s reference on the chain.'} Zama’s access-control contract decides which cells can be opened, not this page.
            </p>
          </section>

          <div className="lower">
            <section>
              <h2>Try to peek</h2>
              <p>Ask {mode === 'local' ? 'the mocked decryption service' : 'Zama’s decryption service'} for the cash floor, using an account that is not part of the loan.</p>
              <button className="secondary" onClick={() => void tryAsOutsider()} disabled={!loan || !isOutsider || !!busy}>Decrypt as an outsider</button>
              {mode === 'testnet' && !isOutsider && <p className="note">{wallet ? 'Switch your wallet to an account' : 'Connect an account'} that is neither the lender nor the borrower to try this.</p>}
              {probe && <p className="probe" role="status">{probe}</p>}
            </section>

            <section>
              <h2>What the public record shows</h2>
              {sent.length === 0 ? (
                <p className="note">Transactions you send in this session appear here.</p>
              ) : (
                <ul className="record">
                  {sent.map((tx) => (
                    <li key={tx.hash}>
                      <span>{tx.by}: {tx.label[0]!.toLowerCase() + tx.label.slice(1)}</span>
                      <TxLink hash={tx.hash} />
                      {tx.ciphertexts.length > 0 && <span className="note">Amounts moved: {tx.ciphertexts.map((c) => <code key={c}>{short(c)} </code>)}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <h2>What this does not prove</h2>
              <ul className="limits">
                <li>It shows one wallet held enough at one moment, not that the company is solvent.</li>
                <li>A borrower could borrow cash just before a check. Surprise checks make that harder, not impossible.</li>
                <li>Debts and other accounts are invisible to it.</li>
                <li>Turning public USDC into the confidential token is visible, amount included. After that, amounts are encrypted.</li>
                <li>The code is unaudited and for testnet only.</li>
              </ul>
            </section>
          </div>
        </>
      )}
    </main>
  );

  // Plain functions rather than components, so inputs keep focus between renders.
  function NowPanel() {
    if (!ready) return <h2>Loading…</h2>;
    if (mode === 'testnet' && !wallet && step < 5) {
      return (
        <>
          <h2>{loan ? `You are viewing loan ${loan.id} as the public` : 'Connect a wallet to start'}</h2>
          <p>To act, use a browser wallet with two test accounts, one as lender and one as borrower. Connect either one now. When a step needs the other, switch accounts in your wallet and this page follows. Each needs a little test BNB for gas.</p>
          {connectControl()}
        </>
      );
    }
    if (starting && loan) {
      return (
        <>
          <h2>Start another loan</h2>
          <p>Loan {loan.id.toString()} stays as it is, and its undrawn money stays in it.{wallet && <> The account your wallet is on now, {short(wallet)}, becomes the lender.</>}</p>
          {proposeControls('Start a new loan')}
          <button className="secondary small other" disabled={!!busy} onClick={() => setStarting(false)}>Back to loan {loan.id.toString()}</button>
        </>
      );
    }
    return StepPanel();
  }

  function connectControl() {
    // With several wallets installed the visitor picks one, so another cannot answer in its place.
    const choices = wallets.length > 1 ? wallets : [wallets[0]];
    return (
      <div className="actions">
        {choices.map((w) => (
          <button key={w?.id ?? 'only'} disabled={!!busy} onClick={() => run(() => chain.connectWallet(w, setWallet))}>
            {choices.length > 1 ? `Connect ${w!.name}` : 'Connect wallet'}
          </button>
        ))}
      </div>
    );
  }

  function proposeControls(label: string) {
    if (mode === 'testnet' && !wallet) return connectControl();
    const valid = mode === 'local' || (isAddress(borrowerInput) && !!wallet && !isAddressEqual(borrowerInput, wallet));
    return (
      <div className="actions">
        {mode === 'testnet' && (
          <label>Borrower’s address<input value={borrowerInput} onChange={(e) => setBorrowerInput(e.target.value.trim())} placeholder="0x…" spellCheck={false} /></label>
        )}
        <button disabled={!!busy || !valid } onClick={newLoan}>{label}</button>
      </div>
    );
  }

  function roleAction(role: chain.Party, label: string, fn: Parameters<typeof act>[0]) {
    const ok = acting(role);
    return (
      <div className="actions">
        <button disabled={!!busy || !ok} onClick={act(fn)}>{label}</button>
        {!ok && <span className="note">Switch your wallet to the {role}, {short(loan![role])}.</span>}
      </div>
    );
  }

  /** A borrower step that needs cash. On testnet the borrower can top up here, and must if they never held the token. */
  function cashAction(label: string, fn: Parameters<typeof act>[0]) {
    if (mode === 'local' || !acting('borrower')) return roleAction('borrower', label, fn);
    const topUp = (
      <button key="top-up" className={neverFunded ? undefined : 'secondary'} disabled={!!busy} onClick={act((l, p) => chain.topUp(l.borrower, p))}>Top up to 1,500 test cUSDC</button>
    );
    const next = <button key="next" className={neverFunded ? 'secondary' : undefined} disabled={!!busy || neverFunded} onClick={act(fn)}>{label}</button>;
    return (
      <div className="actions">
        {neverFunded ? [topUp, next] : [next, topUp]}
        {neverFunded && <span className="note">Top up first. This account has never held test cUSDC, so a check would fail.</span>}
      </div>
    );
  }

  function StepPanel() {
    if (step === 0) {
      return <><h2>The lender proposes a loan</h2><p>300 in total, 100 per tranche. The borrower must keep at least 1,000 in cash. All three numbers are encrypted before they leave the browser.</p>{proposeControls('Propose the loan')}</>;
    }
    if (step === 1) {
      return (
        <>
          <h2>The borrower reads the terms and accepts</h2>
          <p>After this the terms are fixed. The lender cannot take the undrawn 300 back unless a check fails, a deadline is missed or the loan ends.{mode === 'testnet' && ' Top up first: the borrower needs at least 1,000 to pass the first check.'}</p>
          {cashAction('Accept the loan', chain.accept)}
        </>
      );
    }
    if (loan!.status === Status.CheckOpen) {
      if (deadlineMissed) return <><h2>The borrower missed the deadline</h2><p>The lender can now freeze the loan and take back the undrawn money.</p>{roleAction('lender', 'Freeze the loan', chain.freeze)}</>;
      return <><h2>The lender asked. The borrower must answer</h2><p>The borrower lets the contract compare their balance. The lender does not get access to it. The deadline is {when(loan!.deadline)}.</p>{roleAction('borrower', 'Answer the check', chain.answerCheck)}</>;
    }
    if (step === 2) {
      return <><h2>The borrower asks for the first tranche</h2><p>Either side can request a check. The borrower may do it once a day, so a lender cannot hold money back by never asking. Their cash stays in their own wallet.{mode === 'testnet' && ' They need at least 1,000 to pass. A failed check closes the loan, so top up first if unsure.'}</p>{cashAction('Request and answer a check', chain.borrowerCheck)}</>;
    }
    if (step === 3) {
      return (
        <>
          <h2>{passed === undefined ? 'The first check is done' : passed ? 'Passed. 100 moved to the borrower' : 'The first check failed'}</h2>
          <p>{passed === false ? 'The lender now sees the balance, and the undrawn money went back to them.' : 'The lender learned that the borrower holds at least the floor, and nothing else. Next, the borrower spends 1,200 on a supplier.'}</p>
          {roleAction('borrower', 'Spend 1,200', async (l, p) => { await chain.spend(l, chain.SPEND, p); localStorage.setItem(spentKey(l), 'yes'); })}
        </>
      );
    }
    if (step === 4) {
      return <><h2>The lender asks for a surprise check</h2><p>The borrower’s cash has fallen. The lender cannot see that, but can ask at any time.</p>{roleAction('lender', 'Request a check', chain.requestCheck)}</>;
    }
    const cash = val('lender', 'disclosed');
    const title =
      loan!.status === Status.Frozen ? 'Frozen after a missed deadline'
      : loan!.status === Status.Closed ? 'This loan is closed'
      : passed === undefined ? 'The second check is done'
      : passed ? 'Passed again' : 'Failed. No tranche was paid';
    const text =
      loan!.status >= Status.Frozen ? 'The undrawn money went back to the lender.'
      : passed === undefined ? 'Only the lender and the borrower can open the result. To everyone else, a fail looks the same as a pass.'
      : passed ? 'The lender still knows only that the borrower is above the floor.'
      : `Now, and only now, the lender sees the balance${typeof cash === 'bigint' ? `: ${money(cash)}` : ''}. The undrawn money went back to the lender. To everyone else, a fail looks the same as a pass.`;
    return <><h2>{title}</h2><p>{text}</p>{proposeControls('Start a new loan')}</>;
  }
}

function PublicFacts({ loan }: { loan?: Loan }) {
  if (!loan) return <span className="blank">Not yet</span>;
  const status = { 1: 'Proposed', 2: 'Active', 3: 'Check open', 4: 'Frozen', 5: 'Closed' }[loan.status];
  return (
    <span className="facts">
      {status}, {loan.checkCount} {loan.checkCount === 1 ? 'check' : 'checks'}
      {loan.endsAt > 0n && <span className="note">Ends {when(loan.endsAt)}</span>}
    </span>
  );
}

function TxLink({ hash }: { hash: Hex }) {
  const url = chain.txUrl(hash);
  return url ? <a href={url} target="_blank" rel="noreferrer">{short(hash)}</a> : <code>{short(hash)}</code>;
}
