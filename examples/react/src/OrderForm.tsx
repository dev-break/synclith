import type { FormEvent } from 'react';
import { useState } from 'react';
import { placeOrder } from '../../shared/api.js';
import { useDatasetData, useDatasets } from './synclith.js';

export function OrderForm() {
  // Only the data. The form does not render again when a check begins or ends.
  const countries = useDatasetData('countries', []);
  const rates = useDatasetData('tax-rates', []);
  const { isReady } = useDatasets(['countries', 'tax-rates']);
  const [country, setCountry] = useState('KZ');
  const [taxCode, setTaxCode] = useState('standard');
  const [net, setNet] = useState('100');
  const [message, setMessage] = useState('');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setMessage('');
    try {
      const result = await placeOrder({ country, net: Number(net), taxCode });
      setMessage(
        result.status === 'accepted'
          ? `Accepted. Total: ${result.total.toFixed(2)}`
          : 'The tax rate has changed in the meantime. Please check it and send the order again.',
      );
    } catch (reason) {
      setMessage((reason as Error).message);
    }
  };

  return (
    <section>
      <h2>Order</h2>
      <form onSubmit={(event) => void submit(event)}>
        <label>
          Country
          <select
            value={country}
            disabled={!isReady}
            onChange={({ target }) => setCountry(target.value)}
          >
            {countries.map(({ code, name }) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Tax rate
          <select
            value={taxCode}
            disabled={!isReady}
            onChange={({ target }) => setTaxCode(target.value)}
          >
            {rates.map(({ code, name, percent }) => (
              <option key={code} value={code}>
                {name}, {percent}%
              </option>
            ))}
          </select>
        </label>
        <label>
          Net amount
          <input
            type="number"
            min="1"
            required
            value={net}
            onChange={({ target }) => setNet(target.value)}
          />
        </label>
        <button type="submit" className="primary" disabled={!isReady}>
          Place order
        </button>
        {message && (
          <p className="note" role="alert">
            {message}
          </p>
        )}
      </form>
    </section>
  );
}
