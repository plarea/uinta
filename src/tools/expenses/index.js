// STUB — later phase. Manual expense logging first; bank sync (Stripe
// Financial Connections) is a separate later phase per the decision brief.
// Table prefix: exp_. Exposes no tools or routes yet.
export const expensesModule = {
  key: "expenses",
  name: "Expenses",
  description: "Manual expense logging and spending review.",
  implemented: false,
  // No tables yet (A5, #58): declare exp_ tables here, child-first,
  // when the module lands, or account deletion will miss them and the
  // schema-guard test will fail.
  userTables: [],
  mcpTools: [],
  routes: [],
};
