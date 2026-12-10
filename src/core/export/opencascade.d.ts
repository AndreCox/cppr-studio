declare module 'opencascade.js/dist/opencascade.wasm.js' {
  const init: (options?: { locateFile?: (path: string) => string }) => Promise<any>;
  export default init;
}
