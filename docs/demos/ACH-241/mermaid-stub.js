// The demo shows no diagrams: the app loads mermaid only when one shows (web/ui/MermaidDiagram.tsx),
// so the demo bundle points it here instead of inlining it.
export default { initialize() {}, render: async () => ({ svg: '' }) };
