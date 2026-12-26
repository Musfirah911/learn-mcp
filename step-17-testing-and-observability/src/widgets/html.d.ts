// The Worker imports the built widget HTML as a string.
declare module "*.html?raw" {
  const html: string;
  export default html;
}

// The skill files in skills/ are bundled as strings the same way.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
