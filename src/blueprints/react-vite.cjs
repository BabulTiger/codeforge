'use strict';
/** codeforge blueprint — React 19 + Vite + TypeScript SPA with accessible components, hooks, error boundary and vitest tests. */
const U = require('../util.cjs');
const H = require('./helpers.cjs');

const ID = 'react-vite';

function generate(spec = {}) {
  const name = U.slug(spec.name || 'web-app');
  const Title = U.pascal(spec.name || 'Web App').replace(/([a-z])([A-Z])/g, '$1 $2');
  const files = [];
  const add = (path, content) => files.push({ path, content });

  add('package.json', JSON.stringify({
    name, version: '0.1.0', private: true, type: 'module',
    scripts: { dev: 'vite', build: 'tsc -b && vite build', preview: 'vite preview', test: 'vitest run', typecheck: 'tsc --noEmit' },
    dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
    devDependencies: { '@testing-library/react': '^16.1.0', '@testing-library/jest-dom': '^6.6.0', '@types/react': '^19.0.0', '@types/react-dom': '^19.0.0', '@vitejs/plugin-react': '^4.3.4', jsdom: '^25.0.0', typescript: '^5.7.0', vite: '^6.0.0', vitest: '^3.0.0' },
  }, null, 2) + '\n');
  add('index.html', `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1" />\n    <meta name="description" content="${Title} — built with codeforge" />\n    <title>${Title}</title>\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.tsx"></script>\n  </body>\n</html>\n`);
  add('vite.config.ts', `import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n\nexport default defineConfig({\n  plugins: [react()],\n  test: { environment: 'jsdom', globals: true, setupFiles: ['./src/test/setup.ts'] },\n});\n`);
  add('tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ES2022', lib: ['ES2022', 'DOM', 'DOM.Iterable'], module: 'ESNext', moduleResolution: 'bundler', jsx: 'react-jsx', strict: true, noUnusedLocals: true, noUnusedParameters: true, noFallthroughCasesInSwitch: true, noUncheckedSideEffectImports: true, skipLibCheck: true, isolatedModules: true, noEmit: true, types: ['vitest/globals', '@testing-library/jest-dom'] },
    include: ['src'],
  }, null, 2) + '\n');
  add('src/vite-env.d.ts', `/// <reference types="vite/client" />\n`);
  add('.gitignore', H.gitignore());
  add('src/test/setup.ts', `import '@testing-library/jest-dom/vitest';\n`);

  add('src/main.tsx', `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import App from './App';

const container = document.getElementById('root');
if (!container) throw new Error('Root element #root not found');
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`);

  add('src/styles.css', `:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f8fafc;
  --text: #0f172a;
  --muted: #64748b;
  --border: #e2e8f0;
  --primary: #2563eb;
  --primary-fg: #ffffff;
  --danger: #b91c1c;
  --radius: 0.75rem;
  --font: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #0b1220; --surface: #111a2e; --text: #e2e8f0; --muted: #94a3b8; --border: #1e293b; --primary: #60a5fa; --primary-fg: #0b1220; --danger: #f87171; }
}
* { box-sizing: border-box; }
body { margin: 0; font-family: var(--font); background: var(--bg); color: var(--text); line-height: 1.5; }
button { font: inherit; }
.app { max-width: 44rem; margin: 0 auto; padding: 2rem 1.25rem; }
.card { border: 1px solid var(--border); border-radius: var(--radius); padding: 1rem 1.25rem; background: var(--surface); }
.btn { height: 2.5rem; padding: 0 1rem; border-radius: 0.5rem; border: 1px solid transparent; background: var(--primary); color: var(--primary-fg); font-weight: 600; cursor: pointer; }
.btn:focus-visible, input:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.btn[disabled] { opacity: 0.6; cursor: not-allowed; }
.field { display: flex; flex-direction: column; gap: 0.25rem; margin-bottom: 0.75rem; }
.field label { font-weight: 600; font-size: 0.875rem; }
.field input { height: 2.5rem; padding: 0 0.75rem; border: 1px solid var(--border); border-radius: 0.5rem; background: var(--bg); color: var(--text); }
.error { color: var(--danger); font-size: 0.8125rem; margin: 0; min-height: 1.1rem; }
`);

  add('src/hooks/useLocalStorage.ts', `import { useCallback, useEffect, useState } from 'react';

/** State synced to localStorage with JSON encoding; safe in private mode (catches storage errors). */
export function useLocalStorage<T>(key: string, initial: T): [T, (value: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = window.localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage unavailable (private mode / quota) — keep in-memory state */
    }
  }, [key, value]);

  const update = useCallback((next: T | ((prev: T) => T)) => setValue(next), []);
  return [value, update];
}
`);
  add('src/hooks/useFetch.ts', `import { useCallback, useEffect, useState } from 'react';

export interface FetchState<T> { data: T | null; error: string | null; loading: boolean; reload: () => void; }

/** GET JSON with AbortController; reload() re-runs the request. */
export function useFetch<T>(url: string): FetchState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetch(url, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(\`Request failed: \${res.status}\`);
        return (await res.json()) as T;
      })
      .then((json) => setData(json))
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Unknown error');
      })
      .finally(() => setLoading(false));
    return () => controller.abort();
  }, [url, nonce]);

  return { data, error, loading, reload };
}
`);
  add('src/components/ErrorBoundary.tsx', `import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props { children: ReactNode; fallback?: ReactNode; }
interface State { error: Error | null; }

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State { return { error }; }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('ErrorBoundary caught', error, info.componentStack);
  }

  render(): ReactNode {
    if (this.state.error) {
      return this.props.fallback ?? (
        <div role="alert" className="card">
          <h2>Something went wrong</h2>
          <p>{this.state.error.message}</p>
          <button type="button" className="btn" onClick={() => this.setState({ error: null })}>Try again</button>
        </div>
      );
    }
    return this.props.children;
  }
}
`);
  add('src/components/Field.tsx', `import { useId } from 'react';

export interface FieldProps {
  label: string; value: string; onChange: (value: string) => void; type?: string; error?: string; hint?: string; required?: boolean; autoComplete?: string;
}

export function Field({ label, value, onChange, type = 'text', error, hint, required, autoComplete }: FieldProps) {
  const id = useId();
  const errorId = error ? \`\${id}-error\` : undefined;
  const hintId = hint ? \`\${id}-hint\` : undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}{required ? ' *' : ''}</label>
      {hint && <p id={hintId} style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--muted)' }}>{hint}</p>}
      <input id={id} type={type} value={value} required={required} autoComplete={autoComplete} aria-invalid={error ? true : undefined} aria-describedby={[hintId, errorId].filter(Boolean).join(' ') || undefined} onChange={(e) => onChange(e.target.value)} />
      <p className="error" id={errorId} role={error ? 'alert' : undefined}>{error ?? ''}</p>
    </div>
  );
}
`);
  add('src/components/Counter.tsx', `import { useState } from 'react';

export function Counter({ start = 0, step = 1 }: { start?: number; step?: number }) {
  const [count, setCount] = useState(start);
  return (
    <div className="card" style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
      <button type="button" className="btn" onClick={() => setCount((c) => c - step)} aria-label="Decrease">−</button>
      <output aria-live="polite" style={{ fontVariantNumeric: 'tabular-nums', minWidth: '3ch', textAlign: 'center' }}>{count}</output>
      <button type="button" className="btn" onClick={() => setCount((c) => c + step)} aria-label="Increase">+</button>
    </div>
  );
}
`);
  add('src/App.tsx', `import { useState } from 'react';
import { Counter } from './components/Counter';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Field } from './components/Field';
import { useLocalStorage } from './hooks/useLocalStorage';

const EMAIL = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;

export default function App() {
  const [name, setName] = useLocalStorage<string>('${name}:name', '');
  const [email, setEmail] = useState('');
  const [touched, setTouched] = useState(false);
  const emailError = touched && !EMAIL.test(email) ? 'Enter a valid email address, like name@example.com.' : '';

  return (
    <ErrorBoundary>
      <main className="app">
        <header>
          <h1>${Title}</h1>
          <p>React 19 + Vite + TypeScript starter generated by codeforge.</p>
        </header>
        <section className="card" style={{ marginTop: '1.5rem' }}>
          <h2>Say hello</h2>
          <Field label="Your name" value={name} onChange={setName} autoComplete="name" hint="Stored in localStorage" />
          <Field label="Email" type="email" value={email} onChange={(v) => { setEmail(v); setTouched(true); }} error={emailError} required autoComplete="email" />
        </section>
        <section style={{ marginTop: '1.5rem' }}>
          <h2>Counter</h2>
          <Counter />
        </section>
      </main>
    </ErrorBoundary>
  );
}
`);
  add('src/App.test.tsx', `import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import App from './App';

describe('App', () => {
  it('renders the heading', () => {
    render(<App />);
    expect(screen.getByRole('heading', { level: 1, name: '${Title}' })).toBeInTheDocument();
  });

  it('increments the counter', async () => {
    render(<App />);
    const inc = screen.getByRole('button', { name: 'Increase' });
    await userEvent.click(inc);
    expect(screen.getByText('1')).toBeInTheDocument();
  });

  it('shows a validation error for a bad email', async () => {
    render(<App />);
    await userEvent.type(screen.getByLabelText(/Email/), 'not-an-email');
    expect(screen.getByRole('alert')).toHaveTextContent(/valid email/i);
  });
});
`);
  add('README.md', H.readme({
    name, description: spec.description || `${Title} — React 19 + Vite + TypeScript SPA with accessible components, hooks and vitest tests.`,
    commands: ['npm install', 'npm run dev', 'npm test', 'npm run build'], scripts: ['dev: Vite dev server', 'build: tsc -b && vite build', 'test: vitest run (jsdom + testing-library)', 'typecheck: tsc --noEmit'],
    structure: ['src/main.tsx            entry', 'src/App.tsx             page shell', 'src/components/         Field, Counter, ErrorBoundary', 'src/hooks/              useLocalStorage, useFetch', 'src/styles.css          light/dark design tokens', 'src/App.test.tsx        vitest + testing-library tests'],
    notes: ['Dark mode follows prefers-color-scheme via CSS variables', 'Inputs use generated ids via useId + aria-invalid/aria-describedby'],
  }));
  return { files, commands: ['npm run typecheck', 'npm test'], notes: ['React 19, Vite 6, Vitest 3. Tests need jsdom + testing-library (npm install).'] };
}

module.exports = { id: ID, name: 'React + Vite + TypeScript app', description: 'React 19 SPA with Vite, accessible Field/ErrorBoundary/Counter components, hooks and vitest tests.', detect: /react|vite|spa/i, kind: 'frontend', language: 'typescript', generate };
