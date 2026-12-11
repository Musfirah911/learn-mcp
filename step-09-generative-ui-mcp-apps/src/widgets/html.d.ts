// The Worker imports the built widget HTML as a string.
declare module "*.html?raw" {
  const html: string;
  export default html;
}
