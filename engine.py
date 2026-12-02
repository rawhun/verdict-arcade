"""Local case briefs and the shared structure for a Courtroom hearing."""
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone


JURY = (("Sora", "Evidence"), ("Kai", "Feasibility"), ("Mika", "Impact"))
SIDES = ("defense", "opposition")
PHASES = ("Opening statement", "Rebuttal")


class BadCase(ValueError):
    pass


def clean_text(value, minimum, maximum, label):
    if not isinstance(value, str):
        raise BadCase(f"{label} must be text.")
    value = value.strip()
    if not minimum <= len(value) <= maximum:
        raise BadCase(f"{label} must contain {minimum}–{maximum} characters.")
    if re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]", value):
        raise BadCase(f"{label} contains a character that cannot be displayed.")
    return value


def case_record(body):
    if not isinstance(body, dict):
        raise BadCase("Send a JSON object with a case prompt.")
    prompt = clean_text(body.get("prompt"), 3, 2000, "The case prompt")
    points = body.get("interventions", [])
    if not isinstance(points, list) or len(points) > 20:
        raise BadCase("A case can include up to 20 public submissions.")
    points = [clean_text(point, 1, 800, "Each public submission") for point in points]
    case_id = body.get("id", str(uuid.uuid4()))
    if not isinstance(case_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", case_id):
        raise BadCase("The case identifier is invalid.")
    created = body.get("createdAt")
    if created is None:
        created = datetime.now(timezone.utc)
    else:
        try:
            created = datetime.fromisoformat(created.replace("Z", "+00:00"))
            if created.tzinfo is None:
                raise ValueError()
            created = created.astimezone(timezone.utc)
        except (ValueError, TypeError, AttributeError, OverflowError):
            raise BadCase("The filing date must be an ISO timestamp with a time zone.")
    return {"id": case_id, "prompt": prompt, "interventions": points,
            "createdAt": created.isoformat(timespec="milliseconds").replace("+00:00", "Z")}


@dataclass(frozen=True)
class Brief:
    sides: tuple
    speeches: tuple
    votes: tuple
    reasons: tuple
    orders: tuple
    signals: tuple


TYPESCRIPT = Brief(
    ("Adopt TypeScript", "Stay with JavaScript"),
    (("Catch mistakes before they ship", "A renamed field can break every caller that still uses its old name. With shared TypeScript types, the editor points to those callers before the change reaches a user."),
     ("Keep the first release lean", "Every type the team maintains has a cost. For a short-lived prototype with a small surface area, plain JavaScript and a few focused tests can get the idea into users’ hands sooner."),
     ("Start at the seams", "We can type one shared interface first. That lets the team measure whether it catches real mistakes before committing to a broader rollout."),
     ("A type is only a promise", "An API can still return an unexpected value at runtime. Keep boundary validation and test the user journey, whichever language the court selects.")),
    (1, -1, 1),
    (("A mismatched field is a concrete fault the compiler can demonstrate.", "A tiny disposable prototype offers little evidence of recurring interface mistakes."),
     ("An incremental rollout gives the team a workable entry point.", "The setup and learning time land before the first release."),
     ("Shared types make future changes easier for the next maintainer.", "An immediate user trial can matter more than maintaining a temporary build.")),
    (("Adopt TypeScript incrementally", "Start with a shared API contract and keep runtime validation at the boundary.", "Type one shared response and rename a field. Compare the feedback with the JavaScript version."),
     ("Keep this release in JavaScript", "For a short delivery window, ship the smallest tested flow and record the interface errors that slip through.", "Revisit typing the first time a contract changes across two modules.")),
    ((r"\b(long.term|maintainers?|multiple teams|shared (?:api|types?|interfaces?)|large (?:project|team)|years|type errors?|type safety|refactor|experienced in typescript|already (?:use|know) typescript)\b", 2),
     (r"\b(hackathon|throwaway|disposable|one.off|one.day|tomorrow|this weekend|no (?:typescript|build step)|tiny prototype|(?:already|only) knows? (?:javascript|the existing stack)|two weeks to ship|short deadline|no time to learn|short.lived)\b", -3))
)

DATABASE = Brief(
    ("Choose PostgreSQL", "Start with SQLite"),
    (("Share writes across workers", "A server database gives several application instances one place to coordinate writes. PostgreSQL also offers indexing and transaction tools for more complex queries."),
     ("Make deployment one file simpler", "SQLite keeps a small local database in the application’s own deployment. For a single writer, removing a separate database service can simplify setup and recovery."),
     ("Test the traffic pattern", "Run two writers against the same workflow. The meaningful comparison is how each database behaves when one request waits for another."),
     ("Measure the cost of operating it", "An extra service needs backups, access management and a recovery plan. Test restoring a SQLite copy as part of the comparison.")),
    (1, -1, -1),
    (("Multiple concurrent writers support the server database case.", "The brief offers no demonstrated cross-instance write requirement."),
     ("A managed PostgreSQL instance can fit the existing deployment.", "A single local file has fewer moving parts to provision."),
     ("Shared state across instances avoids an architectural move later.", "A small installation benefits from a simpler first deployment.")),
    (("Use PostgreSQL for shared state", "Keep all application instances on one transactional source of truth.", "Load-test a typical write and rehearse restoring a backup."),
     ("Start small with SQLite", "A single-instance deployment can use a local database while its write workload is modest.", "Test two concurrent write paths and document the threshold that would trigger a migration.")),
    ((r"\b(concurrent writers|multiple (?:writers|instances|servers)|many writers|replicas|horizontal scaling|managed postgres)\b", 3),
     (r"\b(single (?:instance|writer|user)|offline|on.device|embedded|local.only)\b", -3))
)

ARCHITECTURE = Brief(
    ("Use a modular monolith", "Split into services"),
    (("Keep one deployment boundary", "A module can own its data and expose a clear interface inside one process. Cross-module changes can then ship together and share a transaction."),
     ("Give independent workloads room", "An expensive background job or a separately owned domain may need its own scaling and release schedule. A service boundary makes that separation explicit."),
     ("Split where pressure appears", "Define module ownership now and instrument slow operations. Extracting one measured bottleneck is easier to justify than guessing which services the team will need."),
     ("Count the cost of coordination", "If one team regularly waits for another team’s release, a shared deployment already has a price. Compare that delay with the cost of a separate service.")),
    (1, 1, -1),
    (("There is no measured boundary that requires a network hop yet.", "The reported release or scaling bottleneck gives a service a concrete job."),
     ("A single deployment keeps tracing and recovery manageable.", "Separate teams and release processes make independent deployment feasible."),
     ("Clear modules leave a practical route to later extraction.", "Independent releases can limit how much one team delays another.")),
    (("Keep one deployable application", "Enforce module ownership and capture evidence of release or scaling trouble.", "Identify the first candidate module and measure its workload for one release."),
     ("Extract one service first", "Give the clearest independently owned workload its own interface and deployment.", "Test a failure and a rollback across that boundary before extracting anything else.")),
    ((r"\b(small team|solo|two developers|early.stage|single team|prototype)\b", 3),
     (r"\b(independent (?:teams|deployments|releases)|separate teams|isolated scaling|bottleneck|different release)\b", -3))
)

RELEASE = Brief(
    ("Ship a focused release", "Finish the broader scope"),
    (("Get one real decision from users", "A small release can answer whether someone will complete the core task. A broad feature list makes it harder to tell which part changed their behavior."),
     ("Deliver a complete user journey", "A cut-down product can give a misleading result if the missing step is why customers would use it. Trace the whole path from first visit to a useful outcome."),
     ("Draw the line at the outcome", "Choose one audience and one end-to-end task. Keep every step that audience needs, then defer extras until there is evidence for them."),
     ("Protect the promised workflow", "List any commitments, accessibility needs or required integrations. A feature that unlocks the core task belongs in the first release.")),
    (1, 1, -1),
    (("A focused release can expose a specific assumption to a user test.", "A missing prerequisite would undermine a test of the product’s value."),
     ("One complete path is a realistic unit to build and support.", "An existing commitment makes including the required capability necessary."),
     ("A small audience can benefit from an early usable workflow.", "A broken end-to-end journey will distort what the team learns.")),
    (("Release one complete workflow", "Define a narrow audience and build the smallest end-to-end experience that gives them a real outcome.", "Ask three intended users to complete that task and record where they stop."),
     ("Complete the critical path first", "Include the dependency the customer needs to reach the promised result.", "Map the missing step to the customer task and test it with one representative user.")),
    ((r"\b(prototype|time.to.market|validate|pilot|early feedback)\b", 2),
     (r"\b(contractual|required integration|binding contract|cannot complete|missing prerequisite|regulatory)\b", -3))
)


MOBILE = Brief(
    ("Launch the web app first", "Launch a native app first"),
    (("Make the first visit effortless", "A web link takes a tester straight to the product. A small team can fix a broken first-run experience and put the change in every tester’s hands in one deployment."),
     ("Start where the task happens", "If the core task relies on a phone’s sensors, background processing or deep operating-system integration, a browser prototype may test the wrong experience."),
     ("Separate access from immersion", "Test the whole journey in a mobile browser on the devices your audience uses. Measure first-task completion and record exactly where a platform limitation appears."),
     ("Test a real device constraint", "A happy-path browser demo says little about a task that must survive interruptions. Compare a minimal native prototype during one actual field session.")),
    (1, 1, -1),
    (("Following a shared link offers a specific acquisition path to test.", "A device capability required for the core task is a concrete platform constraint."),
     ("One deployable client fits a small team’s first release.", "Existing native experience can make a device-first prototype feasible."),
     ("An accessible browser trial can reach a broad initial audience.", "People using the product on the move need the core task to work under real conditions.")),
    (("Launch a mobile-friendly web trial", "Deliver one complete journey through a shareable link. Track any device constraint that actually prevents someone finishing it.", "Watch three target users open the link and complete the task on their own phones."),
     ("Prototype the native workflow first", "The device-dependent part of the experience deserves a test before a broader rollout.", "Build only the hardest device interaction and test it in its intended environment.")),
    ((r"\b(small team|shareable|no install|cross.platform|search traffic|solo|links?)\b", 2),
     (r"\b(background location|bluetooth|continuous tracking|native.only|offline.first|device sensors|native experience)\b", -4))
)


def excerpt(text, limit=88):
    text = " ".join(text.split())
    if len(text) <= limit:
        return text
    return text[:limit - 1].rsplit(" ", 1)[0] + "…"


def general_brief(prompt):
    clean = prompt.strip(" ?.!\n")
    alternatives = re.split(r"\s+(?:or|versus|vs\.?)\s+", clean, maxsplit=1, flags=re.I)
    if len(alternatives) == 2:
        first = re.sub(r"^(?:should (?:we|i)\s+(?:use |choose |adopt )?|which is better[, :]*)", "", alternatives[0], flags=re.I)
        a, b = (excerpt(first or alternatives[0], 45), excerpt(alternatives[1], 45))
        sides = (a, b)
        openings = (
            (f"Put {a} to the test", f"Give {a} one representative task, a time limit and a success condition. Record what the trial establishes before making a wider commitment."),
            (f"Give {b} a fair hearing", f"Run {b} against that same task under the same constraints. A useful comparison needs the effort, quality and failure cases from both trials."))
    else:
        sides = ("Run a small trial", "Resolve the open question first")
        openings = (
            ("Make the proposal testable", f"For “{excerpt(clean)}”, identify the smallest reversible decision. Try it with one representative case and define an observable success condition."),
            ("Name the missing assumption", "Identify what would make the proposal fail and who would bear the cost. A decision needs evidence about that risk before the team commits."))
    return Brief(
        sides, openings + (
            ("Limit the commitment", "Set a time limit and a clear stop condition. A reversible test can produce evidence without committing everyone to the outcome."),
            ("Check the comparison", "Ask whether the test covers the difficult case. Record one result that would persuade each side to change its position.")),
        (-1, 1, -1),
        (("A stated observation gives the trial a concrete starting point.", "The record needs a comparable result or a measurable observation."),
         ("A bounded trial is feasible if the decision is reversible.", "The reported cost or constraint makes the trial harder to reverse."),
         ("A limited pilot can yield feedback from the people affected.", "The cost of a wrong decision should be clearer before a broad commitment.")),
        (("Authorize a limited comparison", "Use one representative task and decide what outcome would justify a wider rollout.", "Record the outcome, cost and failure case from that task."),
         ("Gather a comparable result", "The local brief cannot establish which option is best from this record. Reopen the question once both sides can point to an observation.", "Submit your goal, most important constraint and one result from a small test.")),
        ((r"\b(measured|tested|observed|reversible|tested with users|pilot succeeded)\b", 2),
         (r"\b(irreversible|unaffordable|failed|missing|unavailable)\b", -2))
    )


def select_brief(prompt):
    patterns = ((r"\btypescript\b", TYPESCRIPT),
                (r"\b(sqlite|postgres(?:ql)?)\b", DATABASE),
                (r"\b(microservices?|monolith(?:ic)?)\b", ARCHITECTURE),
                (r"\b(native (?:mobile )?app|mobile app|web app versus native|pwa)\b", MOBILE),
                (r"\b(mvp|minimum viable product|ship early|launch early|feature.complete)\b", RELEASE))
    for pattern, brief in patterns:
        if re.search(pattern, prompt, re.I):
            return brief
    return general_brief(prompt)


def offline_hearing(record):
    brief = select_brief(record["prompt"])
    points = record["interventions"]
    # Count a constraint once even if the clerk receives the same statement twice.
    evidence = "\n".join([record["prompt"]] + points)
    scores = list(brief.votes)
    for pattern, weight in brief.signals:
        if re.search(pattern, evidence, re.I):
            scores = [s + weight for s in scores]
    arguments = [{"side": SIDES[i % 2], "phase": PHASES[i // 2], "title": title, "text": text}
                 for i, (title, text) in enumerate(brief.speeches)]
    if points:
        point = excerpt(points[-1], 110)
        arguments[2]["text"] += f' The gallery adds “{point}”. Include that condition in the trial.'
        arguments[3]["text"] += " Check whether the gallery’s observation holds in a second case."
    jurors = []
    for i, (name, focus) in enumerate(JURY):
        side = 0 if scores[i] > 0 else 1
        jurors.append({"name": name, "focus": focus, "vote": SIDES[side], "reason": brief.reasons[i][side]})
    defense_count = sum(j["vote"] == "defense" for j in jurors)
    winner = 0 if defense_count >= 2 else 1
    title, text, next_step = brief.orders[winner]
    return dict(record, mode="offline", sides=dict(zip(SIDES, brief.sides)), arguments=arguments,
                jurors=jurors, verdict={"winner": SIDES[winner], "title": title, "text": text, "nextStep": next_step})
