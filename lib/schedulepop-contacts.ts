import type { SupabaseClient } from "@supabase/supabase-js";

type PhoneRow = {
  employee_name: string | null;
  phone_number: string | null;
  shift_date: string | null;
};

type IncomingShift = {
  employee_name: string;
  phone_number: string | null;
};

function employeeKey(value: string) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Keep numbers already captured for an employee when a new SchedulePop response omits them. */
export async function preserveSchedulePopPhones(
  supabase: SupabaseClient,
  clubId: string,
  rows: IncomingShift[],
) {
  const names = Array.from(new Set(rows.map((row) => row.employee_name).filter(Boolean)));
  if (!names.length) return;

  const knownPhones = new Map<string, string>();
  const pageSize = 500;
  const maxRows = 10000;

  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const { data, error } = await supabase
      .from("schedulepop_shifts")
      .select("employee_name, phone_number, shift_date")
      .eq("club_id", clubId)
      .in("employee_name", names)
      .not("phone_number", "is", null)
      .order("shift_date", { ascending: false })
      .range(offset, offset + pageSize - 1);

    if (error) {
      console.warn("SchedulePop phone history lookup failed:", error.message);
      return;
    }

    const savedRows = (data ?? []) as PhoneRow[];
    for (const saved of savedRows) {
      const key = saved.employee_name ? employeeKey(saved.employee_name) : "";
      const phone = saved.phone_number?.trim();
      if (key && phone && !knownPhones.has(key)) knownPhones.set(key, phone);
    }
    if (savedRows.length < pageSize) break;
  }

  for (const row of rows) {
    if (row.phone_number) continue;
    row.phone_number = knownPhones.get(employeeKey(row.employee_name)) ?? null;
  }
}
