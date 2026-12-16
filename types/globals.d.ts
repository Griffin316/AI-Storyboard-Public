// Minimal ambient declarations so lib/premiere.js type-checks against Adobe's API types.
declare function require(id: string): any;
declare const module: { exports: any };
declare function setTimeout(handler: () => void, ms?: number): number;
declare module "premierepro" {
  const api: import("@adobe/premierepro").premierepro;
  export = api;
}
