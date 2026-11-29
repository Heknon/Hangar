// Files imported `with { type: "file" }`: Bun gives their path, inside the compiled binary when it is one.
declare module "*.wasm" {
  const path: string;
  export default path;
}
declare module "*.data" {
  const path: string;
  export default path;
}
