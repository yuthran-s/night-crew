export function evaluateFormula(formula: string): unknown {
  const calculator = new Function(`"use strict"; return (${formula});`);
  return calculator();
}
