from orderkit.shipping import shipping_cost


def test_shipping_cost_never_decreases_with_weight():
    weights = range(0, 20001, 250)
    costs = [shipping_cost(weight, 0) for weight in weights]
    for (lighter, cheaper), (heavier, pricier) in zip(zip(weights, costs), zip(weights[1:], costs[1:])):
        assert pricier >= cheaper, f"{heavier} g costs {pricier}, less than {lighter} g at {cheaper}"
