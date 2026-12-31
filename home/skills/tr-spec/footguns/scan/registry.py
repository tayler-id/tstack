"""The rule registry. Each rule is named after one row id in a footgun file."""

from collections.abc import Callable, Iterator
from dataclasses import dataclass

Hit = tuple[str, int, str]  # file, line, what was found


@dataclass
class Rule:
    id: str
    layer: str  # the footgun file stem the row lives in
    check: Callable[..., Iterator[Hit]]
    # An opinionated rule enforces one of several valid fixes, so it runs only when the
    # plan's Footguns table lists its id (or with --all).
    opinionated: bool = False


RULES: dict[str, Rule] = {}


def rule(footgun_id: str, layer: str, opinionated: bool = False):
    def register(check):
        if footgun_id in RULES:
            raise ValueError(f"two rules for {footgun_id}")
        RULES[footgun_id] = Rule(footgun_id, layer, check, opinionated)
        return check

    return register
