// Same 51 lines for the desktop check, local loopback and paired live runs.
export const rows = Array.from({ length: 50 }, (_, i) =>
  "ERROR 12:20:" + String(i).padStart(2, "0") + " task failed at checkout\n");
export const log = rows.join("") + "ERROR validation UNIQUE-42\n";
