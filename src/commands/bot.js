import { Bot, RescheduleLimitError, FatalBotError } from '../lib/bot.js';
import { getConfig } from '../lib/config.js';
import { log, sleep, isSocketHangupError } from '../lib/utils.js';

const COOLDOWN = 3600; // 1 hour in seconds

// The bot only books dates strictly earlier than this.
// It is the real appointment read from the portal, further capped by -c if that is earlier.
// `current` is what the portal shows: { date, ... }, { date: null } when nothing is booked, or null if unreadable.
function resolveCurrentDate(current, cap) {
  const portalDate = current && current.date;
  if (portalDate && cap) {
    if (cap < portalDate) {
      log(`Only booking dates before ${cap} (-c); portal appointment is ${portalDate}`);
      return cap;
    }
    if (cap > portalDate) {
      log(`-c ${cap} is later than the real appointment; using portal date ${portalDate}`);
    }
    return portalDate;
  }
  if (portalDate) return portalDate;
  if (cap) {
    log(current
      ? `No appointment booked yet; only booking dates before ${cap} (-c)`
      : `Using -c ${cap} because the portal appointment could not be read`);
    return cap;
  }
  throw new FatalBotError(current
    ? 'No appointment is booked yet; pass -c to set the latest date the bot may book (it books dates before -c)'
    : 'Could not read the current appointment from the portal and no -c date was given');
}

export async function botCommand(options) {
  const config = getConfig();
  const bot = new Bot(config, { dryRun: options.dryRun });
  const targetDate = options.target;
  const minDate = options.min;
  let cap = options.current;

  if (cap) {
    log(`Upper bound from -c: ${cap}`);
  }

  if (options.dryRun) {
    log(`[DRY RUN MODE] Bot will only log what would be booked without actually booking`);
  }

  if (targetDate) {
    log(`Target date: ${targetDate}`);
  }

  if (minDate) {
    log(`Minimum date: ${minDate}`);
  }

  while (true) {
    try {
      const { headers: sessionHeaders, current } = await bot.initialize();
      let currentBookedDate = resolveCurrentDate(current, cap);
      log(`Initializing with current date ${currentBookedDate}`);

      while (true) {
        const availableDate = await bot.checkAvailableDate(
          sessionHeaders,
          currentBookedDate,
          minDate
        );

        if (availableDate) {
          const bookedDate = await bot.bookAppointment(sessionHeaders, availableDate);

          if (bookedDate) {
            currentBookedDate = bookedDate;
            // Keep the bound across re-logins even if the portal can't be read later.
            cap = bookedDate;

            if (targetDate && bookedDate <= targetDate) {
              log(`Target date reached! Successfully booked appointment on ${bookedDate}`);
              process.exit(0);
            }
          }
        }

        await sleep(config.refreshDelay);
      }
    } catch (err) {
      if (err instanceof RescheduleLimitError) {
        log(`STOPPING: reschedule limit reached for this account: ${err.message}`);
        process.exit(2);
      }
      if (err instanceof FatalBotError) {
        log(`STOPPING: ${err.message}`);
        process.exit(1);
      }
      if (isSocketHangupError(err)) {
        log(`Socket hangup error: ${err.message}. Trying again after ${COOLDOWN} seconds...`);
        await sleep(COOLDOWN);
      } else {
        log(`Session/authentication error: ${err.message}. Retrying immediately...`);
      }
    }
  }
}
