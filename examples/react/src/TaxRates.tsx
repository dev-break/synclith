import { useState } from 'react';
import { changeTaxRate } from '../../shared/api.js';
import { useDataset } from './synclith.js';

export function TaxRates({ canEdit }: { canEdit: boolean }) {
  const { data: rates, isReady, error } = useDataset('tax-rates', []);
  const [problem, setProblem] = useState('');

  /** Nothing has to be updated here. The commit on the server announces itself. */
  const change = (code: string, value: string) => {
    // An empty field is not 0%. The old rate is still valid, and still on the left.
    if (value === '') return;
    setProblem('');
    changeTaxRate(code, Number(value)).catch((reason: Error) => setProblem(reason.message));
  };

  return (
    <section>
      <h2>Tax rates</h2>
      {!isReady ? (
        <p className="note">{error ? 'Not available right now.' : 'Loading …'}</p>
      ) : (
        <table>
          <tbody>
            {rates.map(({ code, name, percent }) => (
              <tr key={code}>
                <th scope="row">{name}</th>
                <td>{percent}%</td>
                {canEdit && (
                  <td>
                    <input
                      // A new rate from the server replaces what is in the field.
                      key={percent}
                      type="number"
                      min="0"
                      max="100"
                      aria-label={`Percent for ${name}`}
                      defaultValue={percent}
                      onBlur={({ target }) =>
                        Number(target.value) !== percent && change(code, target.value)
                      }
                    />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {problem && (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}
