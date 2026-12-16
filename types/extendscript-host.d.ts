// What cep/host.jsx adds to ExtendScript's global `$` object.
interface $ {
  _aisb: { version: number; call(name: string, args?: any): string };
}

// Utility types the TypeScript checker expects to exist (ExtendScript's ES3 library has none).
type Extract<T, U> = T extends U ? T : never;

// Premiere's unofficial "QE" scripting object: a global that exists after app.enableQE().
declare var qe: any;
