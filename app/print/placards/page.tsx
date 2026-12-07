import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { hasGolfOpsPermission } from "@/lib/permissions";
import { removeNetZeroImportChanges } from "@/lib/change-reconciliation";
import PrintPlacardsToolbar from "@/components/PrintPlacardsToolbar";

type PrintPageProps = {
  searchParams: Promise<{
    date?: string;
    mode?: string;
    cutStack?: string;
    holes?: string;
    from?: string;
    to?: string;
    design?: string;
    course?: string;
  }>;
};

type OperationalSettings = {
  placardDesign?: "bold" | "clean";
  cutAndStack?: boolean;
  holeOrder?: "1-18" | "18-1";
  cleanUpNames?: boolean;
  cleanupLabels?: string[];
  cleanupTags?: string[];
  customCleanupRules?: Array<{
    value: string;
    mode: "start" | "anywhere";
    enabled: boolean;
  }>;
};

type TeeSheetSlot = {
  id: number;
  tee_time: string;
  course: string | null;
  starting_hole: number | null;
  starting_position: string | null;
  slot_position: number;
  player_name: string | null;
  bag_number: string | null;
  cart_number: string | null;
  cw: string | null;
};

type ChangeRecord = {
  id: number;
  import_id: string | null;
  change_type:
    | "ADDED"
    | "REMOVED"
    | "TIME_CHANGED"
    | "HOLE_CHANGED"
    | "REPLACED";
  player_name: string | null;
  member_id: string | number | null;
  bag_number: string | null;
  tee_time: string | null;
  status: string;
  old_value: Record<string, unknown> | null;
  new_value: Record<string, unknown> | null;
};

type Placard = {
  key: string;
  teeTime: string;
  course: string;
  rawStartingPosition: string;
  startingPosition: string;
  cartNumbers: string[];
  slotGroup: "A" | "B";
  players: TeeSheetSlot[];
};

function normalize(value: string | null | undefined) {
  return (value ?? "")
    .trim()
    .toLowerCase();
}

function formatTime(value: string) {
  if (!value) {
    return "";
  }

  const [hourText, minute] =
    value.split(":");

  let hour =
    Number(hourText);

  const meridiem =
    hour >= 12
      ? "PM"
      : "AM";

  if (hour === 0) {
    hour = 12;
  } else if (hour > 12) {
    hour -= 12;
  }

  return `${hour}:${minute} ${meridiem}`;
}

function getStringValue(
  record: Record<string, unknown> | null,
  key: string
) {
  if (!record) {
    return null;
  }

  const value =
    record[key];

  return typeof value === "string"
    ? value
    : null;
}

function getNumberValue(
  record: Record<string, unknown> | null,
  key: string
) {
  if (!record) {
    return null;
  }

  const value =
    record[key];

  return typeof value === "number"
    ? value
    : null;
}

function displayStartingHole(
  startingPosition: string | null,
  startingHole: number | null
) {
  const position =
    (startingPosition ?? "")
      .trim()
      .toUpperCase();

  /*
    Shotgun positions:
    1A, 1B, 10A, etc.
  */

  if (/^\d+[A-Z]$/.test(position)) {
    return position;
  }

  /*
    Regular tee times:
    F / F9 / F9/18 = Hole 1
  */

  if (position.startsWith("F")) {
    return "1";
  }

  /*
    Regular tee times:
    B / B9 / B9/18 = Hole 10
  */

  if (position.startsWith("B")) {
    return "10";
  }

  if (/^\d+$/.test(position)) {
    return position;
  }

  if (
    startingHole !== null &&
    startingHole !== undefined
  ) {
    return String(startingHole);
  }

  const numeric =
    position.match(/\d+/);

  return numeric
    ? numeric[0]
    : "";
}

function rawPosition(
  startingPosition: string | null,
  startingHole: number | null
) {
  return (
    startingPosition ??
    startingHole?.toString() ??
    ""
  )
    .trim()
    .toUpperCase();
}

function slotGroup(
  position: number
): "A" | "B" {
  return position <= 2
    ? "A"
    : "B";
}

function positionNumber(value: string) {
  const match =
    value.match(/\d+/);

  return match
    ? Number(match[0])
    : 999;
}

function buildPlacards(
  slots: TeeSheetSlot[]
) {
  const groups =
    new Map<
      string,
      TeeSheetSlot[]
    >();

  for (const slot of slots) {
    if (!slot.player_name) {
      continue;
    }

    // Cart signs follow the tee sheet's fixed pairs (slots 1+2 and 3+4).
    // Cart assignments can be stale or differ after a same-day player change.
    const position =
      rawPosition(
        slot.starting_position,
        slot.starting_hole
      );

    const pair =
      slotGroup(slot.slot_position);

    const key = [
      slot.tee_time,
      slot.course ?? "",
      position,
      pair,
    ].join("|");

    if (!groups.has(key)) {
      groups.set(
        key,
        []
      );
    }

    groups
      .get(key)!
      .push(slot);
  }

  return Array.from(
    groups.entries()
  ).map(
    ([key, players]) => {
      const first =
        players[0];

      return {
        key,

        teeTime:
          first.tee_time,

        course:
          first.course ?? "",

        rawStartingPosition:
          rawPosition(
            first.starting_position,
            first.starting_hole
          ),

        startingPosition:
          displayStartingHole(
            first.starting_position,
            first.starting_hole
          ),

        cartNumbers:
          [...new Set(
            players
              .map((player) =>
                player.cart_number?.trim()
              )
              .filter((value): value is string => Boolean(value))
          )],

        slotGroup:
          slotGroup(
            first.slot_position
          ),

        players:
          [...players].sort(
            (a, b) =>
              a.slot_position -
              b.slot_position
          ),
      };
    }
  ) as Placard[];
}

function placardHasPlayer(
  placard: Placard,
  playerName: string | null,
  bagNumber: string | null
) {
  const targetName =
    normalize(playerName);

  const targetBag =
    normalize(bagNumber);

  return placard.players.some(
    (player) => {
      const playerNameValue =
        normalize(
          player.player_name
        );

      const playerBagValue =
        normalize(
          player.bag_number
        );

      if (
        targetBag &&
        playerBagValue &&
        targetBag ===
          playerBagValue
      ) {
        return true;
      }

      if (
        targetName &&
        playerNameValue &&
        targetName ===
          playerNameValue
      ) {
        return true;
      }

      return false;
    }
  );
}

function findPlacardsForChange(
  change: ChangeRecord,
  placards: Placard[]
) {
  const matches =
    new Set<string>();

  /*
    For ADDED / REPLACED / TIME CHANGED /
    HOLE CHANGED, the useful sign is the
    golfer's CURRENT sign.
  */

  if (
    change.change_type !==
    "REMOVED"
  ) {
    const newPlayer =
      getStringValue(
        change.new_value,
        "player_name"
      );

    const newBag =
      getStringValue(
        change.new_value,
        "bag_number"
      );

    const playerName =
      newPlayer ??
      change.player_name;

    const bagNumber =
      newBag ??
      change.bag_number;

    for (const placard of placards) {
      if (
        placardHasPlayer(
          placard,
          playerName,
          bagNumber
        )
      ) {
        matches.add(
          placard.key
        );
      }
    }

    /*
      If identity matching worked,
      use that precise current sign.
    */

    if (matches.size > 0) {
      return matches;
    }
  }

  /*
    REMOVED PLAYER

    That golfer no longer exists on
    the current tee sheet, so find the
    current cart sign occupying the
    golfer's old physical position.
  */

  const oldTime =
    getStringValue(
      change.old_value,
      "tee_time"
    ) ??
    change.tee_time;

  const oldCourse =
    getStringValue(
      change.old_value,
      "course"
    );

  const oldStartingPosition =
    getStringValue(
      change.old_value,
      "starting_position"
    );

  const oldStartingHole =
    getNumberValue(
      change.old_value,
      "starting_hole"
    );

  const oldSlotPosition =
    getNumberValue(
      change.old_value,
      "slot_position"
    );

  const oldCartNumber =
    getStringValue(
      change.old_value,
      "cart_number"
    );

  const oldRawPosition =
    rawPosition(
      oldStartingPosition,
      oldStartingHole
    );

  const oldSlotGroup =
    oldSlotPosition
      ? slotGroup(
          oldSlotPosition
        )
      : null;

  const candidates = placards.filter((placard) => {
    if (oldTime && placard.teeTime !== oldTime) return false;
    if (oldCourse && normalize(placard.course) !== normalize(oldCourse)) return false;
    if (oldRawPosition && placard.rawStartingPosition !== oldRawPosition) return false;
    return true;
  });

  /*
    Prefer a known cart assignment, then the original pair of slots.
    This identifies one physical sign even when several groups share a tee time.
  */
  if (oldCartNumber) {
    const cartMatches = candidates.filter((placard) =>
      placard.cartNumbers.some(
        (cartNumber) => normalize(cartNumber) === normalize(oldCartNumber)
      )
    );
    if (cartMatches.length > 0) {
      return new Set(cartMatches.map((placard) => placard.key));
    }
  }

  if (oldSlotGroup && oldTime && oldCourse && oldRawPosition) {
    const pairMatches = candidates.filter(
      (placard) => placard.slotGroup === oldSlotGroup
    );
    if (pairMatches.length > 0) {
      return new Set(pairMatches.map((placard) => placard.key));
    }
  }

  // With a full time/course/starting-position location, at most the two
  // cart signs in that tee-time group can be relevant. If the record lacks
  // enough detail to narrow it further, never expand to every sign at a time.
  if (
    oldTime &&
    oldCourse &&
    oldRawPosition &&
    candidates.length <= 2
  ) {
    return new Set(candidates.map((placard) => placard.key));
  }

  // Older records with incomplete locations are safe only when there is one
  // possible current sign. Ambiguous rows are skipped instead of printing
  // the entire field at that tee time.
  if (candidates.length === 1) {
    return new Set([candidates[0].key]);
  }

  return matches;
}

function filterPlacardsForChanges(
  placards: Placard[],
  changes: ChangeRecord[]
) {
  const wantedKeys =
    new Set<string>();

  for (const change of changes) {
    const matches =
      findPlacardsForChange(
        change,
        placards
      );

    for (
      const key of matches
    ) {
      wantedKeys.add(key);
    }
  }

  return placards.filter(
    (placard) =>
      wantedKeys.has(
        placard.key
      )
  );
}

function cutStackOrder(
  placards: Placard[]
) {
  const split =
    Math.ceil(
      placards.length / 2
    );

  const firstHalf =
    placards.slice(
      0,
      split
    );

  const secondHalf =
    placards.slice(split);

  const result:
    Placard[] = [];

  for (
    let i = 0;
    i < split;
    i++
  ) {
    if (firstHalf[i]) {
      result.push(
        firstHalf[i]
      );
    }

    if (secondHalf[i]) {
      result.push(
        secondHalf[i]
      );
    }
  }

  return result;
}

export default async function PrintPlacardsPage({
  searchParams,
}: PrintPageProps) {
  const supabase =
    await createClient();

  const {
    data: {
      user,
    },
  } =
    await supabase.auth.getUser();

  if (!user) {
    redirect("/");
  }
  const allowed =
    await hasGolfOpsPermission(
      "tee_sheet"
    );

  if (!allowed) {
    redirect("/dashboard");
  }
  const {
    data: profile,
  } =
    await supabase
      .from("profiles")
      .select("club_id")
      .eq("id", user.id)
      .single();

  if (!profile?.club_id) {
    return (
      <main className="p-10">
        Unable to determine your club.
      </main>
    );
  }

  const params =
    await searchParams;

  const date =
    typeof params.date ===
      "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(
      params.date
    )
      ? params.date
      : null;

  if (!date) {
    return (
      <main className="p-10">
        A valid tee sheet date is required.
      </main>
    );
  }

  const mode =
    params.mode ===
      "changes"
      ? "changes"
      : "all";

  const courseFilter =
    params.course?.toLowerCase() === "eagle"
      ? "Eagle"
      : params.course?.toLowerCase() === "talon"
        ? "Talon"
        : null;

  /*
    CLUB OPERATIONAL SETTINGS

    Query-string values still win when the
    toolbar explicitly changes an option.

    When an option is not present in the URL,
    use the saved Club Settings as the default.
  */

  const {
    data: operationalSettingsRow,
  } =
    await supabase
      .from(
        "club_operational_settings"
      )
      .select("settings")
      .eq(
        "club_id",
        profile.club_id
      )
      .maybeSingle();

  const operationalSettings =
    (
      operationalSettingsRow?.settings &&
      typeof operationalSettingsRow.settings ===
        "object"
        ? operationalSettingsRow.settings
        : {}
    ) as OperationalSettings;

  const defaultCutStack =
    operationalSettings.cutAndStack ??
    true;

  const defaultHoleOrder =
    operationalSettings.holeOrder ??
    "1-18";

  const defaultDesign =
    operationalSettings.placardDesign ??
    "bold";

  const cutStack =
    params.cutStack === "1"
      ? true
      : params.cutStack === "0"
        ? false
        : defaultCutStack;

  const holeOrder =
    params.holes === "desc"
      ? "desc"
      : params.holes === "asc"
        ? "asc"
        : defaultHoleOrder ===
            "18-1"
          ? "desc"
          : "asc";

  const fromTime =
    params.from ?? "";

  const toTime =
    params.to ?? "";

  const design =
    params.design === "clean"
      ? "clean"
      : params.design === "bold"
        ? "bold"
        : defaultDesign;

  /*
    CURRENT TEE SHEET
  */

  let slotQuery =
    supabase
      .from(
        "tee_sheet_slots"
      )
      .select(`
        id,
        tee_time,
        course,
        starting_hole,
        starting_position,
        slot_position,
        player_name,
        bag_number,
        cart_number,
        cw
      `)
      .eq(
        "club_id",
        profile.club_id
      )
      .eq(
        "sheet_date",
        date
      )
      .not(
        "player_name",
        "is",
        null
      );

  if (fromTime) {
    slotQuery =
      slotQuery.gte(
        "tee_time",
        fromTime
      );
  }

  if (toTime) {
    slotQuery =
      slotQuery.lte(
        "tee_time",
        toTime
      );
  }

  const {
    data: slotData,
    error: slotError,
  } =
    await slotQuery;

  if (slotError) {
    console.error(
      "Placard slot load error:",
      slotError
    );

    return (
      <main className="p-10">
        Unable to load the tee sheet.
      </main>
    );
  }

  const slots =
    (slotData ??
      []) as TeeSheetSlot[];

  // Pull list data for lessons, clinics, and fittings on this date.
  const [lessonsResult, eventsResult] = await Promise.all([
    supabase.from("foretees_lessons")
      .select("lesson_time, instructor_name, member_name, lesson_type")
      .eq("club_id", profile.club_id).eq("lesson_date", date).eq("source", "FORETEES"),
    supabase.from("golfgenius_events")
      .select("id, event_type, event_name, start_time, location, golfgenius_registrations(participant_name, appointment_time)")
      .eq("club_id", profile.club_id).eq("event_date", date).eq("active", true)
      .order("start_time", { ascending: true, nullsFirst: false }),
  ]);
  // Supabase limits an unbounded select to a page of rows. Read every member
  // so the report can find members whose records fall beyond the first page.
  const members: any[] = [];
  const memberPageSize = 1000;
  let memberOffset = 0;
  while (true) {
    const memberPage = await supabase.from("members")
      .select("id, full_name, first_name, last_name, bag_number")
      .eq("club_id", profile.club_id)
      .order("id", { ascending: true })
      .range(memberOffset, memberOffset + memberPageSize - 1);
    if (memberPage.error) {
      console.error("Lesson report member bag load error:", memberPage.error);
      break;
    }
    const pageMembers = memberPage.data ?? [];
    members.push(...pageMembers);
    if (pageMembers.length < memberPageSize) break;
    memberOffset += memberPageSize;
  }
  const nameTokens = (value: string) => {
    const raw = value.trim().toLowerCase();
    const normalized = raw.includes(",")
      ? `${raw.slice(raw.indexOf(",") + 1)} ${raw.slice(0, raw.indexOf(","))}`
      : raw;
    const tokens = normalized.replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
    const suffixes = ["jr", "sr", "ii", "iii", "iv", "v"];
    if (tokens.length > 1 && suffixes.includes(tokens[tokens.length - 1])) tokens.pop();
    return tokens;
  };
  const namesMatch = (reportedName: string, memberName: string) => {
    const reported = nameTokens(reportedName);
    const member = nameTokens(memberName);
    if (!reported.length || !member.length) return false;
    if ([...reported].sort().join(" ") === [...member].sort().join(" ")) return true;
    if (reported.length < 2 || member.length < 2) return false;

    const reportedFirst = reported[0];
    const memberFirst = member[0];
    const shorterFirst = reportedFirst.length <= memberFirst.length ? reportedFirst : memberFirst;
    const longerFirst = reportedFirst.length <= memberFirst.length ? memberFirst : reportedFirst;
    const nicknameGroups = [
      ["ken", "kenneth"],
      ["steve", "steven", "stephen"],
      ["tom", "thomas", "tommy"],
      ["mike", "michael", "mikey"],
      ["bob", "robert", "bobby"],
      ["ray", "raymond"],
    ];
    const nicknameMatch = nicknameGroups.some((group) =>
      group.includes(reportedFirst) && group.includes(memberFirst)
    );
    const firstMatches = reportedFirst === memberFirst || nicknameMatch ||
      (shorterFirst.length >= 3 && longerFirst.startsWith(shorterFirst));
    if (!firstMatches || reported[reported.length - 1] !== member[member.length - 1]) return false;

    const reportedMiddle = reported.slice(1, -1);
    const memberMiddle = member.slice(1, -1);
    const sharedMiddleCount = Math.min(reportedMiddle.length, memberMiddle.length);
    for (let i = 0; i < sharedMiddleCount; i += 1) {
      if (reportedMiddle[i][0] !== memberMiddle[i][0]) return false;
    }
    return true;
  };
  const bagFor = (name: string | null) => {
    if (!name?.trim()) return "";
    const matches = members.filter((m: any) => {
      const names = [m.full_name, `${m.first_name ?? ""} ${m.last_name ?? ""}`];
      return names.some((candidate: string) => candidate.trim() && namesMatch(name, candidate));
    });
    // Duplicate member rows can exist. Use the bag if every populated match agrees.
    const matchingBags = [...new Set(
      matches
        .map((member: any) => String(member.bag_number ?? "").trim())
        .filter(Boolean)
    )];
    return matchingBags.length === 1 ? matchingBags[0] : "";
  };
  const pullItems = [
    ...(lessonsResult.data ?? []).map((x: any) => ({
      time: x.lesson_time ?? "", category: "Lesson", name: x.member_name ?? "", instructor: x.instructor_name ?? "", detail: x.lesson_type ?? "", bag: bagFor(x.member_name),
    })),
    ...(eventsResult.data ?? []).flatMap((event: any) =>
      (event.golfgenius_registrations ?? []).map((person: any) => ({
        time: person.appointment_time ?? event.start_time ?? "", category: event.event_type === "FITTING" ? "Fitting" : "Clinic",
        name: person.participant_name ?? "", instructor: "", detail: event.event_name ?? "", bag: bagFor(person.participant_name),
      }))
    ),
  ].sort((a, b) => a.time.localeCompare(b.time) || a.name.localeCompare(b.name));

  let placards =
    buildPlacards(
      slots
    );

  if (courseFilter) {
    placards = placards.filter(
      (placard) =>
        normalize(placard.course) ===
        normalize(courseFilter)
    );
  }

  /*
    PRINT CHANGES ONLY
  */

  if (mode === "changes") {
    const {
      data: changeData,
      error: changeError,
    } =
      await supabase
        .from(
          "tee_sheet_changes"
        )
        .select(`
          id,
          import_id,
          change_type,
          member_id,
          player_name,
          bag_number,
          tee_time,
          status,
          old_value,
          new_value
        `)
        .eq(
          "club_id",
          profile.club_id
        )
        .eq(
          "sheet_date",
          date
        )
        .eq(
          "status",
          "OPEN"
        );

    if (changeError) {
      console.error(
        "Placard changes load error:",
        changeError
      );
    }

    const rawChanges =
      (changeData ??
        []) as ChangeRecord[];

    // Match the Changes screen's open-change list: opposite ADDED/REMOVED
    // rows for the same player and tee-sheet location cancel out. Without
    // this, stale duplicate rows can make Changes Only include the full field.
    const visibleChangeIds = new Set(
      removeNetZeroImportChanges(
        rawChanges.map((change) => ({
          ...change,
          id: String(change.id),
        }))
      ).map((change) => change.id)
    );

    const changes = rawChanges.filter((change) =>
      visibleChangeIds.has(String(change.id))
    );

    placards =
      filterPlacardsForChanges(
        placards,
        changes
      );
  }

  /*
    SORT
  */

  placards.sort(
    (a, b) => {
      const timeCompare =
        a.teeTime.localeCompare(
          b.teeTime
        );

      if (timeCompare !== 0) {
        return timeCompare;
      }

      const aHole =
        positionNumber(
          a.startingPosition
        );

      const bHole =
        positionNumber(
          b.startingPosition
        );

      const holeCompare =
        holeOrder === "asc"
          ? aHole - bHole
          : bHole - aHole;

      if (holeCompare !== 0) {
        return holeCompare;
      }

      return a.startingPosition.localeCompare(
        b.startingPosition,
        undefined,
        {
          numeric: true,
        }
      );
    }
  );

  if (cutStack) {
    placards =
      cutStackOrder(
        placards
      );
  }

  return (
    <>
      <PrintPlacardsToolbar
        date={date}
        mode={mode}
        course={
          courseFilter === "Eagle"
            ? "eagle"
            : courseFilter === "Talon"
              ? "talon"
              : "all"
        }
        placardCount={
          placards.length
        }
        cutStack={cutStack}
        holeOrder={holeOrder}
        design={design}
      />

      <main className="print-page">
        <section className="pull-list-page">
          <h1>Lessons, Clinics &amp; Fittings</h1>
          <h2>{new Date(`${date}T12:00:00`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" })}</h2>
          {pullItems.length ? <table><thead><tr><th>Time</th><th>Type</th><th>Member / Participant</th><th>Instructor</th><th>Bag Slot</th><th>Lesson / Event</th></tr></thead><tbody>
            {pullItems.map((item, i) => <tr key={`${item.category}-${item.name}-${item.time}-${i}`}><td>{item.time ? formatTime(item.time.slice(0,5)) : "—"}</td><td>{item.category}</td><td>{item.name || "—"}</td><td>{item.instructor || "—"}</td><td>{item.bag || "—"}</td><td>{item.detail || "—"}</td></tr>)}
          </tbody></table> : <p>No lessons, clinics, or fittings scheduled.</p>}
        </section>
        {placards.length === 0 ? (
          <div className="empty-state">
            <h2>
              {mode === "changes"
                ? "No changed cart signs to print"
                : "No cart signs to print"}
            </h2>

            <p>
              {mode === "changes"
                ? "There are no open tee sheet changes requiring a new cart sign."
                : "No matching cart signs were found for this request."}
            </p>
          </div>
        ) : (
          <div className="placard-list">
            {placards.map(
              (placard) => (
                <article
                  key={
                    placard.key
                  }
                  className={[
                    "placard",
                    design ===
                      "clean"
                      ? "clean-design"
                      : "bold-design",
                  ].join(" ")}
                >
                  <div className="inner-border">
                    <header className="sign-header">
                      <div className="club-course">
                        <div>The TwinEagles Club</div>

                        {placard.course ? (
                          <div
                            className={[
                              "course-name",
                              placard.course.trim().toLowerCase() === "eagle"
                                ? "course-eagle"
                                : placard.course.trim().toLowerCase() === "talon"
                                  ? "course-talon"
                                  : "",
                            ].filter(Boolean).join(" ")}
                          >
                            {placard.course}
                          </div>
                        ) : null}
                      </div>

                    </header>

                    <div className="watermark">
                      <img
                        src="/twineagles-logo.png"
                        alt=""
                        className="watermark-logo"
                      />
                    </div>

                    <div className="player-area">
                      {placard.players.map(
                        (player) => (
                          <div
                            key={
                              player.id
                            }
                            className="player-name"
                          >
                            {cleanPlayerName(
                              player.player_name,
                              operationalSettings
                            )}
                          </div>
                        )
                      )}
                    </div>

                    <footer className="sign-footer">
                      <div className="hole-block">
                        <span>Hole:</span>
                        <strong>
                          {placard.startingPosition ||
                            "—"}
                        </strong>
                      </div>

                      <div className="time-block">
                        <span>Time:</span>
                        <strong>
                          {formatTime(
                            placard.teeTime
                          )}
                        </strong>
                      </div>
                    </footer>
                  </div>

                  <span className="crop crop-tl" />
                  <span className="crop crop-tr" />
                  <span className="crop crop-bl" />
                  <span className="crop crop-br" />
                </article>
              )
            )}
          </div>
        )}
      </main>

      <style>{`
        * {
          box-sizing: border-box;
        }

        body {
          margin: 0;
          background: #f2f3f5;
          color: #000;
        }

        .print-toolbar {
          position: sticky;
          top: 0;
          z-index: 50;
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 16px;
          padding: 10px 14px;
          background: #f8f9fb;
          border-bottom: 1px solid #dfe3e8;
          font-family: Arial, sans-serif;
        }

        .toolbar-left {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 10px;
        }

        .toolbar-control,
        .toolbar-close {
          height: 36px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border: 0;
          border-radius: 6px;
          padding: 0 14px;
          background: #e8ebef;
          color: #374151;
          font-size: 13px;
          text-decoration: none;
          cursor: pointer;
        }

        .toolbar-print {
          background: #5965e8;
          color: white;
          font-weight: 700;
        }

        .time-control,
        .design-control,
        .course-control {
          display: inline-flex;
          align-items: center;
          gap: 7px;
          font-family: Arial, sans-serif;
          color: #64748b;
          font-size: 13px;
        }

        .time-control input,
        .design-control select,
        .course-control select {
          height: 36px;
          border: 1px solid #d1d5db;
          border-radius: 5px;
          background: white;
          padding: 0 8px;
          font-size: 13px;
        }

        .design-control select {
          min-width: 180px;
        }

        .course-control select {
          min-width: 132px;
        }

        .sign-count {
          font-family: Arial, sans-serif;
          color: #64748b;
          font-size: 13px;
          white-space: nowrap;
        }

        .print-page {
          padding: 24px 0 40px;
        }
        .pull-list-page { width: 760px; min-height: 9.8in; margin: 0 auto 24px; padding: 28px; background: white; font-family: Arial, sans-serif; page-break-after: always; break-after: page; }
        .pull-list-page h1 { margin: 0 0 6px; text-align: center; font-size: 24px; }
        .pull-list-page h2 { margin: 0 0 24px; text-align: center; font-size: 15px; font-weight: normal; }
        .pull-list-page table { width: 100%; border-collapse: collapse; font-size: 12px; }
        .pull-list-page th, .pull-list-page td { border: 1px solid #888; padding: 7px 6px; text-align: left; }
        .pull-list-page th { background: #e9edf3; }

        .placard-list {
          width: 760px;
          margin: 0 auto;
        }

        .placard {
          position: relative;
          width: 760px;
          height: 475px;
          margin: 0 auto 18px;
          padding: 8px;
          background: white;
          border: 3px solid #111;
          page-break-inside: avoid;
          break-inside: avoid;
          font-family: Georgia, "Times New Roman", serif;
        }

        .inner-border {
          position: relative;
          width: 100%;
          height: 100%;
          border: 1px solid #555;
          padding: 12px 42px 20px;
          overflow: hidden;
        }

        .sign-header {
          position: relative;
          z-index: 3;
          text-align: center;
          font-weight: 700;
        }

        .club-course {
          font-size: 26px;
          line-height: 1.1;
        }

        .course-name {
          display: block;
          margin-top: 4px;
          font-size: 50px;
          font-weight: 800;
          letter-spacing: 0.08em;
          line-height: 1;
          text-transform: uppercase;
        }

        .course-eagle {
          color: #8a6500;
        }

        .course-talon {
          color: #1f3a5f;
        }

        .event-name {
          margin-top: 2px;
          font-size: 18px;
          line-height: 1.1;
        }

        .watermark {
          position: absolute;
          inset: 72px 0 88px;
          display: flex;
          align-items: center;
          justify-content: center;
          pointer-events: none;
          z-index: 1;
        }

        .watermark-logo {
          width: 285px;
          max-height: 285px;
          object-fit: contain;
          opacity: 0.18;
          filter: grayscale(80%);
        }

        .player-area {
          position: absolute;
          z-index: 2;
          top: 110px;
          left: 45px;
          right: 45px;
          bottom: 95px;
          display: flex;
          flex-direction: column;
          justify-content: center;
          align-items: center;
        }

        .player-name {
          text-align: center;
          font-size: 54px;
          line-height: 1.12;
          font-weight: 700;
          white-space: normal;
        }

        .sign-footer {
          position: absolute;
          z-index: 3;
          left: 58px;
          right: 58px;
          bottom: 38px;
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 16px;
          font-size: 34px;
          font-weight: 700;
        }

        .hole-block {
          display: flex;
          align-items: baseline;
          gap: 8px;
          white-space: nowrap;
        }

        .time-block {
          display: flex;
          align-items: baseline;
          justify-content: flex-end;
          gap: 8px;
          white-space: nowrap;
        }

        .hole-block strong {
          font-size: 42px;
        }

        .time-block strong {
          font-size: 46px;
        }

        .clean-design .player-name {
          font-family: Arial, sans-serif;
          font-size: 47px;
        }

        .clean-design .club-course,
        .clean-design .event-name,
        .clean-design .sign-footer {
          font-family: Arial, sans-serif;
        }

        .crop {
          position: absolute;
          width: 30px;
          height: 30px;
          pointer-events: none;
        }

        .crop-tl {
          top: -4px;
          left: -4px;
          border-top: 2px solid #000;
          border-left: 2px solid #000;
        }

        .crop-tr {
          top: -4px;
          right: -4px;
          border-top: 2px solid #000;
          border-right: 2px solid #000;
        }

        .crop-bl {
          bottom: -4px;
          left: -4px;
          border-bottom: 2px solid #000;
          border-left: 2px solid #000;
        }

        .crop-br {
          bottom: -4px;
          right: -4px;
          border-bottom: 2px solid #000;
          border-right: 2px solid #000;
        }

        .empty-state {
          width: 600px;
          margin: 80px auto;
          padding: 50px;
          background: white;
          border-radius: 8px;
          text-align: center;
          font-family: Arial, sans-serif;
        }

        @media print {
          @page {
            size: letter portrait;
            margin: 0.22in;
          }

          body {
            background: white;
          }

          .print-toolbar {
            display: none !important;
          }

          .print-page {
            padding: 0;
          }

          .pull-list-page { width: 100%; min-height: 0; height: 10.55in; margin: 0; padding: 0.15in; page-break-after: always; break-after: page; }
          .pull-list-page h1 { font-size: 20pt; }
          .pull-list-page table { font-size: 10pt; }
          .pull-list-page th, .pull-list-page td { padding: 0.08in 0.06in; }
          .placard-list {
            width: 100%;
          }

          .placard {
            width: 100%;
            height: 5.17in;
            margin: 0;
            padding: 0.05in;
            border-width: 2px;
          }

          .placard:nth-child(odd) {
            margin-bottom: 0.22in;
          }

          .placard:nth-child(even) {
            margin-bottom: 0;
            page-break-after: always;
            break-after: page;
          }

          .placard:nth-child(2n + 3) {
            page-break-before: always;
            break-before: page;
          }

          .placard:last-child {
            page-break-after: auto;
          }

          .inner-border {
            padding:
              0.12in
              0.38in
              0.18in;
          }

          .club-course {
            font-size: 23pt;
          }

          .event-name {
            font-size: 15pt;
          }

          .watermark-logo {
            width: 2.65in;
            max-height: 2.65in;
            opacity: 0.18;
          }

          .player-area {
            top: 1.05in;
            bottom: 0.9in;
          }

          .player-name {
            font-size: 39pt;
          }

          .sign-footer {
            left: 0.55in;
            right: 0.55in;
            bottom: 0.48in;
            font-size: 21pt;
          }
        }
      `}</style>
    </>
  );
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanPlayerName(
  value: string | null,
  settings: OperationalSettings
) {
  let result = (value ?? "").trim();

  if (!result || settings.cleanUpNames === false) {
    return result;
  }

  const customRules = Array.isArray(settings.customCleanupRules)
    ? settings.customCleanupRules.filter((rule) => rule.enabled)
    : [];

  const defaultLabels = [
    "Talon", "Eagle", "PGA/Industry", "PGA Golf Pass", "PGA",
    "Event Guest", "Fam Guest", "Recip Guest", "Reciprocal", "Recip",
    "Guest", "Staff", "Member", "Outing",
  ];

  const defaultTags = ["SPT", "RNT", "SOC", "PGM", "JPGA", "BBE"];

  const startLabels = [
    ...(Array.isArray(settings.cleanupLabels) ? settings.cleanupLabels : defaultLabels),
    ...customRules
      .filter((rule) => rule.mode === "start")
      .map((rule) => rule.value),
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  let changed = true;
  while (changed && result) {
    changed = false;
    for (const label of startLabels) {
      const next = result.replace(
        new RegExp(`^${escapeRegExp(label)}(?:\\s+|[-–—:]+\\s*)`, "i"),
        ""
      );
      if (next !== result) {
        result = next.trim();
        changed = true;
        break;
      }
    }
  }

  const anywhereLabels = [
    ...(Array.isArray(settings.cleanupTags) ? settings.cleanupTags : defaultTags),
    ...customRules
      .filter((rule) => rule.mode === "anywhere")
      .map((rule) => rule.value),
  ].filter(Boolean);

  for (const label of anywhereLabels) {
    result = result.replace(
      new RegExp(`(?:^|\\s)${escapeRegExp(label)}(?=\\s|$)`, "gi"),
      " "
    );
  }

  return result.replace(/\s{2,}/g, " ").trim();
}
