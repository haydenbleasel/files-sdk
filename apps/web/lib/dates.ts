/** The latest of a list of ISO dates, skipping the missing ones. */
export const newestDate = (
  dates: readonly (string | null)[]
): string | undefined => {
  let newest: string | undefined;

  for (const date of dates) {
    if (date && (!newest || Date.parse(date) > Date.parse(newest))) {
      newest = date;
    }
  }

  return newest;
};
