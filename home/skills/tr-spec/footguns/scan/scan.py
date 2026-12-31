# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Scan a project's code for footguns listed in ../*.md.

Each rule is named after one row id. A hit is a finding unless the line, or the line above
it, says `footgun: ignore[<id>] <reason>`. An ignore with no reason is still a finding.

When the project's plan (docs/plan.md by default) has a `## Footguns` table, the report
also lists the table's ids that no rule checks, with the plan's rule text, so a reviewer
works from a fixed list.

Run:        uv run ~/.claude/skills/tr-spec/footguns/scan/scan.py [PROJECT]
Self-test:  uv run ~/.claude/skills/tr-spec/footguns/scan/scan.py --self-test

Exit 0 when nothing was found, 1 when something was, 2 when the scan itself failed.
"""

import argparse
import json
import re
import sys
import tempfile
import textwrap
import traceback
from dataclasses import asdict, dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from project import LAYERS, Project  # noqa: E402
from registry import RULES  # noqa: E402
import rules.fastapi_pydantic  # noqa: E402,F401
import rules.postgres  # noqa: E402,F401
import rules.python  # noqa: E402,F401
import rules.sqlalchemy_alembic  # noqa: E402,F401

FOOTGUNS = HERE.parent
FIXTURES = HERE / "fixtures"
IGNORE = re.compile(r"footgun:\s*ignore\[([a-z0-9, -]+)\]\s*(.*?)\s*(?:-->)?\s*$")


@dataclass
class Finding:
    id: str
    file: str
    line: int
    detail: str
    reason: str | None = None  # set when an ignore comment covers it


def load_rows() -> dict[str, dict[str, str]]:
    """Row id to its file, section and fix, from every footgun file the scanner covers."""
    rows = {}
    for layer in LAYERS:
        section = ""
        for line in (FOOTGUNS / f"{layer}.md").read_text(encoding="utf-8").splitlines():
            if line.startswith("## "):
                section = line[3:].strip()
            match = re.match(r"^\| ([a-z0-9-]+) \|(.*)\|\s*$", line)
            if match and match.group(1) != "Check":
                cells = [c.strip() for c in match.group(2).split(" | ")]
                rows[match.group(1)] = {"layer": layer, "section": section, "fix": cells[2] if len(cells) > 2 else ""}
    return rows


def ignore_reason(project: Project, rel: str, line: int, footgun_id: str) -> str | None:
    source = project.files.get(rel)
    if source is None:
        return None
    for number in (line, line - 1):
        if 1 <= number <= len(source.lines):
            match = IGNORE.search(source.lines[number - 1])
            if match and footgun_id in [i.strip() for i in match.group(1).split(",")]:
                return match.group(2)
    return None


def selected_rules(project: Project, only: set[str] | None, every_rule: bool):
    for rule in RULES.values():
        if only and rule.id not in only:
            continue
        if not every_rule:
            if rule.layer not in project.stack:
                continue
            if rule.opinionated and not (project.plan and rule.id in project.plan.table_ids):
                continue
        yield rule


def run(project: Project, only: set[str] | None = None, every_rule: bool = False) -> tuple[list[Finding], list[str]]:
    findings, crashed = [], []
    for rule in selected_rules(project, only, every_rule):
        try:
            hits = sorted(set(rule.check(project)))
        except Exception:  # a broken rule must not hide the others, and it still fails the run
            crashed.append(f"{rule.id}\n{traceback.format_exc()}")
            continue
        for rel, line, detail in hits:
            reason = ignore_reason(project, rel, line, rule.id)
            if reason == "":
                detail += " (the ignore comment here has no reason, so it doesn't count)"
                reason = None
            findings.append(Finding(rule.id, rel, line, detail, reason))
    return findings, crashed


def unchecked(project: Project, rows: dict) -> list[dict]:
    """Ids the scan can't decide: the plan's table ids with no rule, or every uncovered row."""
    if project.plan:
        out = []
        for row in project.plan.rows:
            missing = [i for i in row.ids if i not in RULES]
            if missing:
                out.append({"ids": missing, "rule": row.rule, "task": row.task})
        return out
    return [
        {"ids": sorted(i for i, r in rows.items() if r["layer"] == layer and i not in RULES), "layer": layer}
        for layer in LAYERS
        if layer in project.stack
    ]


def wrap(text: str, indent: str) -> str:
    return textwrap.fill(text, width=100, initial_indent=indent, subsequent_indent=indent)


def report(project: Project, findings: list[Finding], crashed: list[str], rows: dict) -> str:
    live = [f for f in findings if f.reason is None]
    ignored = [f for f in findings if f.reason is not None]
    out = [f"stack: {', '.join(l for l in LAYERS if l in project.stack) or 'none found'}"]
    out.append(f"plan: {project.plan.path} ({len(project.plan.table_ids)} ids in its Footguns table)" if project.plan else "plan: no ## Footguns table found")
    for rel, line, message in project.parse_errors:
        out.append(f"could not parse {rel}:{line}: {message}")

    out.append(f"\nFINDINGS ({len(live)})")
    for footgun_id in sorted({f.id for f in live}):
        row = rows.get(footgun_id, {})
        out.append(f"\n{footgun_id}  {row.get('layer', '?')}.md, {row.get('section', '?')}")
        out.append(wrap(f"Fix: {row.get('fix', '')}", "  "))
        plan_row = project.plan.row_for(footgun_id) if project.plan else None
        if plan_row:
            where = plan_row.task if plan_row.task == "AGENTS.md" else f"task {plan_row.task}"
            out.append(wrap(f"Plan ({where}): {plan_row.rule}", "  "))
        for f in (f for f in live if f.id == footgun_id):
            out.append(f"  {f.file}:{f.line}  {f.detail}")

    if ignored:
        out.append(f"\nIGNORED ({len(ignored)})")
        for f in ignored:
            out.append(f"  {f.file}:{f.line}  {f.id}  \"{f.reason}\"")

    pending = unchecked(project, rows)
    count = sum(len(item["ids"]) for item in pending)
    if project.plan:
        out.append(f"\nNOT CHECKED BY SCRIPT ({count} ids from the plan, check each by hand)")
        for item in pending:
            out.append(f"  {', '.join(item['ids'])}  (task {item['task']})")
            out.append(wrap(item["rule"], "      "))
    else:
        out.append(f"\nNOT CHECKED BY SCRIPT ({count} rows in the stack's footgun files have no rule)")
        for item in pending:
            out.append(wrap(f"{item['layer']}: {', '.join(item['ids'])}", "  "))

    for crash in crashed:
        out.append(f"\nRULE CRASHED: {crash}")
    return "\n".join(out)


# -- self-test


def parse_fixture(path: Path) -> dict[str, dict[str, str]]:
    cases: dict[str, dict[str, str]] = {"bad": {}, "good": {}}
    kind = rel = None
    for line in path.read_text(encoding="utf-8").splitlines(keepends=True):
        match = re.match(r"^--- (bad|good) (\S+)\s*$", line)
        if match:
            kind, rel = match.groups()
            cases[kind][rel] = ""
        elif kind:
            cases[kind][rel] += line
    return cases


def materialize(files: dict[str, str], root: Path) -> None:
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")


def self_test() -> int:
    rows = load_rows()
    failures = []
    fixtures = {p.stem: p for p in FIXTURES.glob("*.txt")}
    for footgun_id, rule in sorted(RULES.items()):
        row = rows.get(footgun_id)
        if row is None or row["layer"] != rule.layer:
            failures.append(f"{footgun_id}: no row with this id in {rule.layer}.md")
        if footgun_id not in fixtures:
            failures.append(f"{footgun_id}: no fixture in fixtures/{footgun_id}.txt")
            continue
        cases = parse_fixture(fixtures[footgun_id])
        for kind in ("bad", "good"):
            if not cases[kind]:
                failures.append(f"{footgun_id}: the fixture has no {kind} case")
                continue
            with tempfile.TemporaryDirectory() as tmp:
                materialize(cases[kind], Path(tmp))
                project = Project(Path(tmp), all_layers=True)
                for rel, line, message in project.parse_errors:
                    failures.append(f"{footgun_id}: {kind} {rel}:{line} doesn't parse: {message}")
                got = {(rel, line) for rel, line, _ in rule.check(project)}
            if kind == "good" and got:
                failures.append(f"{footgun_id}: fired on the good case at {sorted(got)}")
            if kind == "bad":
                marked = {
                    (rel, number)
                    for rel, text in cases["bad"].items()
                    for number, line in enumerate(text.splitlines(), 1)
                    if "FIRES" in line
                }
                if not got:
                    failures.append(f"{footgun_id}: didn't fire on the bad case")
                elif marked and got != marked:
                    failures.append(f"{footgun_id}: fired at {sorted(got)}, the fixture marks {sorted(marked)}")
    for stem in sorted(fixtures.keys() - RULES.keys()):
        failures.append(f"fixtures/{stem}.txt has no rule")
    failures += ignore_self_test()
    failures += review_self_test()

    uncovered = {layer: sum(1 for i, r in rows.items() if r["layer"] == layer and i not in RULES) for layer in LAYERS}
    print(f"{len(RULES)} rules, {len(fixtures)} fixtures")
    for failure in failures:
        print(f"FAIL {failure}")
    if not failures:
        print("every rule fires where its bad case marks FIRES and stays quiet on its good case")
        print("ignore comments: a reason suppresses a hit, a missing reason doesn't")
        print("--check-review: passes a complete review and names each gap in an incomplete one")
    print("rows with no rule yet: " + ", ".join(f"{layer} {n}" for layer, n in uncovered.items()))
    return 1 if failures else 0


def ignore_self_test() -> list[str]:
    cases = {
        "with reason": ("x.where(User.deleted_at is None)  # footgun: ignore[where-is-none] testing the rule\n", 1),
        "line above": ("# footgun: ignore[where-is-none] testing the rule\nx.where(User.deleted_at is None)\n", 1),
        "no reason": ("x.where(User.deleted_at is None)  # footgun: ignore[where-is-none]\n", 0),
        "other id": ("x.where(User.deleted_at is None)  # footgun: ignore[where-and-or] wrong id\n", 0),
    }
    failures = []
    for name, (code, want_ignored) in cases.items():
        with tempfile.TemporaryDirectory() as tmp:
            materialize({"app/q.py": code}, Path(tmp))
            findings, _ = run(Project(Path(tmp), all_layers=True), only={"where-is-none"}, every_rule=True)
        ignored = sum(1 for f in findings if f.reason is not None)
        if len(findings) != 1 or ignored != want_ignored:
            failures.append(f"ignore comment, {name}: {len(findings)} findings, {ignored} ignored, wanted 1 and {want_ignored}")
    return failures


ANSWER = re.compile(r"^\s*(?:[-*]\s+)?((?:`[a-z0-9-]+`(?:,\s*)?)+)\s+(TEST|CODE|N/A)\b(.*)$", re.M)


def check_review(project: Project, findings: list[Finding], review: str) -> list[str]:
    """What a written review leaves out: scanner hits it dropped, and hand-list ids with no valid answer."""
    problems = []
    lines = review.splitlines()
    for f in findings:
        if not any(f"`{f.id}`" in line and f"{f.file}:{f.line}" in line for line in lines):
            kind = "ignored hit" if f.reason is not None else "finding"
            problems.append(f"{kind} `{f.id}` at {f.file}:{f.line} isn't in the review")

    answers: dict[str, tuple[str, str]] = {}
    for match in ANSWER.finditer(review):
        for footgun_id in re.findall(r"`([a-z0-9-]+)`", match.group(1)):
            answers[footgun_id] = (match.group(2), match.group(3).strip())
    pending = [i for item in unchecked(project, load_rows()) for i in item["ids"]] if project.plan else []
    for footgun_id in pending:
        if footgun_id not in answers:
            problems.append(f"`{footgun_id}` from the plan has no TEST, CODE or N/A answer")
            continue
        kind, evidence = answers[footgun_id]
        first = evidence.split()[0].strip("`") if evidence else ""
        if kind == "TEST":
            path, _, test = first.partition("::")
            name = test.split("::")[-1].split("[")[0]
            source = project.files.get(path)
            if not name or source is None or not re.search(rf"^\s*(async\s+)?def {re.escape(name)}\(", source.text, re.M):
                problems.append(f"`{footgun_id}` TEST names {first or 'nothing'}, which isn't a test in this project")
        elif kind == "CODE":
            path, _, number = first.rpartition(":")
            source = project.files.get(path)
            if source is None or not number.isdigit() or not 1 <= int(number) <= len(source.lines):
                problems.append(f"`{footgun_id}` CODE points at {first or 'nothing'}, which isn't a line in this project")
        elif len(evidence.split()) < 3:
            problems.append(f"`{footgun_id}` N/A needs a reason of a few words")
    return problems


REVIEW_PROJECT = {
    "docs/plan.md": textwrap.dedent("""\
        ## Footguns

        | Check | Rule | Task |
        |---|---|---|
        | `pending-rollback`, `add-no-raise` | Roll back in the `except` | 2 |
        | `refresh-discards` | Flush before refreshing | 3 |
        | `post-200` | `POST /orders` declares `status_code=201` | 2 |
        """),
    "app/routes.py": textwrap.dedent("""\
        from fastapi import APIRouter

        router = APIRouter()


        @router.post("/orders")
        def create_order() -> dict:
            return {}
        """),
    "tests/test_orders.py": textwrap.dedent("""\
        def test_a_duplicate_rolls_back():
            assert True
        """),
}
COMPLETE_REVIEW = textwrap.dedent("""\
    ### Footguns
    - `post-200` app/routes.py:6 has no status_code
    - `pending-rollback`, `add-no-raise` TEST tests/test_orders.py::test_a_duplicate_rolls_back went red with the rollback removed
    - `refresh-discards` N/A the service never calls refresh
    """)


def review_self_test() -> list[str]:
    cases = {
        "complete": (COMPLETE_REVIEW, []),
        "finding dropped": (COMPLETE_REVIEW.replace("- `post-200` app/routes.py:6 has no status_code\n", ""), ["post-200"]),
        "hand id missing": (COMPLETE_REVIEW.replace("`pending-rollback`, `add-no-raise`", "`pending-rollback`"), ["add-no-raise"]),
        "test doesn't exist": (COMPLETE_REVIEW.replace("::test_a_duplicate_rolls_back", "::test_nothing"), ["test_nothing"]),
        "code line past the end": (COMPLETE_REVIEW.replace("N/A the service never calls refresh", "CODE app/routes.py:99"), ["app/routes.py:99"]),
        "n/a with no reason": (COMPLETE_REVIEW.replace("N/A the service never calls refresh", "N/A no"), ["refresh-discards"]),
    }
    failures = []
    with tempfile.TemporaryDirectory() as tmp:
        materialize(REVIEW_PROJECT, Path(tmp))
        project = Project(Path(tmp), all_layers=True)
        findings, _ = run(project, only={"post-200"}, every_rule=True)
        for name, (review, expected) in cases.items():
            problems = check_review(project, findings, review)
            if not expected and problems:
                failures.append(f"--check-review, {name}: reported {problems}")
            for word in expected:
                if not any(word in problem for problem in problems):
                    failures.append(f"--check-review, {name}: no problem mentions {word}, got {problems}")
    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description="Scan a project for footguns from ../*.md")
    parser.add_argument("project", nargs="?", default=".", help="project root (default: current directory)")
    parser.add_argument("--plan", help="file holding the ## Footguns table (default: docs/plan.md, plan.md, ...)")
    parser.add_argument("--json", action="store_true", help="print JSON instead of the text report")
    parser.add_argument("--all", action="store_true", help="run every rule, whatever the stack and plan say")
    parser.add_argument("--only", help="comma-separated row ids to run")
    parser.add_argument("--self-test", action="store_true", help="check every rule against its fixtures")
    parser.add_argument("--check-review", metavar="FILE", help="check that a written review covers every hit and hand-list id")
    args = parser.parse_args()

    if args.self_test:
        return self_test()
    root = Path(args.project).resolve()
    if not root.is_dir():
        print(f"not a directory: {root}", file=sys.stderr)
        return 2
    only = {i.strip() for i in args.only.split(",")} if args.only else None
    unknown = (only or set()) - RULES.keys()
    if unknown:
        print(f"no rule for: {', '.join(sorted(unknown))}", file=sys.stderr)
        return 2

    rows = load_rows()
    project = Project(root, args.plan, all_layers=args.all)
    findings, crashed = run(project, only, args.all)
    if args.check_review:
        problems = check_review(project, findings, Path(args.check_review).read_text(encoding="utf-8"))
        for problem in problems:
            print(f"MISSING {problem}")
        if not project.plan:
            print("no ## Footguns table in the plan, so only scanner hits were checked")
        if not problems:
            print(f"the review covers all {len(findings)} scanner hits and every hand-list id")
        return 2 if crashed else 1 if problems else 0
    if args.json:
        print(json.dumps({
            "stack": sorted(project.stack),
            "plan": project.plan.path if project.plan else None,
            "findings": [asdict(f) for f in findings if f.reason is None],
            "ignored": [asdict(f) for f in findings if f.reason is not None],
            "unchecked": unchecked(project, rows),
            "parse_errors": project.parse_errors,
            "crashed": crashed,
        }, indent=2))
    else:
        print(report(project, findings, crashed, rows))
    if crashed:
        return 2
    return 1 if any(f.reason is None for f in findings) else 0


if __name__ == "__main__":
    sys.exit(main())
