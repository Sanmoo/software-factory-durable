// Frete e taxa de manuseio do pedido. As regras estão em docs/design.md, seção "Frete e manuseio".

/** Frete do pedido, em centavos, pelo peso total em gramas e pelo subtotal em centavos. */
export function shippingCost(weightGrams: number, subtotalCents: number): number {
  void subtotalCents;
  if (weightGrams <= 1000) return 1500;
  if (weightGrams <= 3000) return 1200;
  return 1200 + 300 * Math.floor((weightGrams - 3000) / 1000);
}

/** Taxa de manuseio do pedido, em centavos, pela quantidade de itens. */
export function handlingFee(itemCount: number): number {
  return 200 * itemCount;
}
