import { longDate } from "./ui/format";

/**
 * Said beside every figure that counts planes by the week or month, once no
 * plane has joined the list for a while (database/count-date.ts
 * getListQuietSince): the empty weeks are ours, and say nothing of the airline.
 */
export const quietListSentence = (since: string) =>
  `No aircraft has joined our list since ${longDate(since)}, so any fitted later are missing here.`;
