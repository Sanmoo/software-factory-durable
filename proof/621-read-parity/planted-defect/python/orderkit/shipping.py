"""Frete e taxa de manuseio do pedido. As regras estão em docs/design.md, seção "Frete e manuseio"."""


def shipping_cost(weight_grams: int, subtotal_cents: int) -> int:
    """Frete do pedido, em centavos, pelo peso total em gramas e pelo subtotal em centavos."""
    if weight_grams <= 1000:
        return 1500
    if weight_grams <= 3000:
        return 1200
    return 1200 + 300 * ((weight_grams - 3000) // 1000)


def handling_fee(item_count: int) -> int:
    """Taxa de manuseio do pedido, em centavos, pela quantidade de itens."""
    return 200 * item_count
