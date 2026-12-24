import { useEffect, useState } from 'react';
import type { User } from '../../shared/api.js';
import { onSessionLost, resume, signIn, signOut } from '../../shared/api.js';
import { OrderForm } from './OrderForm.js';
import { SyncState } from './SyncState.js';
import { useDataset } from './synclith.js';
import { TaxRates } from './TaxRates.js';

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [problem, setProblem] = useState('');
  const report = (reason: Error) => setProblem(reason.message);

  useEffect(() => {
    resume().then(setUser, () => undefined);
    return onSessionLost(() => setUser(null));
  }, []);

  const enter = (name: string) => {
    setProblem('');
    signIn(name).then(setUser, report);
  };
  const leave = () => {
    setUser(null);
    signOut().catch(report);
  };

  return (
    <>
      <header>
        <h1>Synclith with React</h1>
        {user && (
          <>
            <SyncState />
            <button type="button" onClick={leave}>
              Sign out {user.name}
            </button>
          </>
        )}
      </header>
      {user ? (
        <main>
          <TaxRates canEdit={user.role === 'manager'} />
          <OrderForm />
          <Discounts />
        </main>
      ) : (
        <main>
          <section>
            <h2>Who are you?</h2>
            <p className="note">Alice may change tax rates and see discounts. Bob may not.</p>
            <p>
              {['alice', 'bob'].map((name) => (
                <button key={name} type="button" onClick={() => enter(name)}>
                  Sign in as {name}
                </button>
              ))}
            </p>
            {problem && (
              <p className="problem" role="alert">
                {problem}
              </p>
            )}
          </section>
        </main>
      )}
    </>
  );
}

/** Not every user may see them. For the others, the dataset does not exist. */
function Discounts() {
  const { data: discounts, isReady } = useDataset('discounts', []);
  if (!isReady) return null;
  return (
    <section>
      <h2>Discounts</h2>
      {discounts.map(({ name, percent }) => (
        <p key={name} className="note">
          {name}: {percent}%
        </p>
      ))}
    </section>
  );
}
