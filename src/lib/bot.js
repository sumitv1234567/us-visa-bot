import { VisaHttpClient } from './client.js';
import { log } from './utils.js';

// Thrown when the portal says this applicant has no reschedules left.
export class RescheduleLimitError extends Error {
  constructor(message) {
    super(message || 'Maximum number of reschedules reached');
    this.name = 'RescheduleLimitError';
  }
}

// Thrown for situations where retrying would be unsafe or pointless.
export class FatalBotError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FatalBotError';
  }
}

export class Bot {
  constructor(config, options = {}) {
    this.config = config;
    this.dryRun = options.dryRun || false;
    this.client = new VisaHttpClient(this.config.locale, this.config.email, this.config.password);
  }

  // Logs in, checks reschedules are still allowed, and reads the real appointment.
  // Returns { headers, current } where current is { date, time, text } or null.
  async initialize() {
    log('Initializing visa bot...');
    const headers = await this.client.login();

    if (!this.config.scheduleId) {
      const ids = await this.client.getScheduleIds(headers);
      if (ids.length === 0) {
        throw new FatalBotError('Could not find a schedule ID on the account page; set SCHEDULE_ID in .env');
      }
      if (ids.length > 1) {
        throw new FatalBotError(`Account has several schedules (${ids.join(', ')}); set SCHEDULE_ID in .env to pick one`);
      }
      // Stored on the config so later re-logins reuse it.
      this.config.scheduleId = ids[0];
      log(`Using schedule ID ${ids[0]} (found on account page)`);
    }

    const status = await this.client.getRescheduleStatus(headers, this.config.scheduleId);
    if (!status.allowed) {
      if (this.dryRun) {
        log(`[DRY RUN] Portal says: ${status.message || 'Limit Reached'} (continuing because this is a dry run)`);
      } else {
        throw new RescheduleLimitError(status.message);
      }
    }

    const current = await this.client.getCurrentAppointment(headers);
    if (current && current.date) {
      log(`Portal shows current appointment: ${current.date} ${current.time}`);
    } else if (current) {
      log('Portal shows no appointment booked yet');
    } else {
      log('WARNING: could not read the current appointment from the portal');
    }

    return { headers, current };
  }

  async checkAvailableDate(sessionHeaders, currentBookedDate, minDate) {
    const dates = await this.client.checkAvailableDate(
      sessionHeaders,
      this.config.scheduleId,
      this.config.facilityId
    );

    if (!dates || dates.length === 0) {
      log("no dates available");
      return null;
    }

    // Filter dates that are better than current booked date and after minimum date
    const goodDates = dates.filter(date => {
      if (date >= currentBookedDate) {
        log(`date ${date} is further than already booked (${currentBookedDate})`);
        return false;
      }

      if (minDate && date < minDate) {
        log(`date ${date} is before minimum date (${minDate})`);
        return false;
      }

      return true;
    });

    if (goodDates.length === 0) {
      log("no good dates found after filtering");
      return null;
    }

    // Sort dates and return the earliest one
    goodDates.sort();
    const earliestDate = goodDates[0];

    log(`found ${goodDates.length} good dates: ${goodDates.join(', ')}, using earliest: ${earliestDate}`);
    return earliestDate;
  }

  // Tries to book `date`. Returns the date the portal confirms, or null if not booked.
  async bookAppointment(sessionHeaders, date) {
    const time = await this.client.checkAvailableTime(
      sessionHeaders,
      this.config.scheduleId,
      this.config.facilityId,
      date
    );

    if (!time) {
      log(`no available time slots for date ${date}`);
      return null;
    }

    if (this.dryRun) {
      log(`[DRY RUN] Would book appointment at ${date} ${time} (not actually booking)`);
      return date;
    }

    log(`attempting to book ${date} ${time}`);
    const result = await this.client.book(
      sessionHeaders,
      this.config.scheduleId,
      this.config.facilityId,
      date,
      time
    );

    if (result.limitReached) {
      throw new RescheduleLimitError(result.message);
    }

    // Trust only what the portal now shows as the appointment.
    const current = await this.client.getCurrentAppointment(sessionHeaders);
    if (current && current.date === date) {
      log(`BOOKED and confirmed on portal: ${current.date} ${current.time}`);
      return current.date;
    }

    if (!current) {
      // We can't tell whether the reschedule went through; stop rather than risk using up more reschedules.
      throw new FatalBotError(
        `booking of ${date} ${time} could not be verified (could not read appointment from portal; ` +
        `response HTTP ${result.status}, page "${result.title}"). Check the portal manually before restarting.`
      );
    }

    log(
      `booking NOT confirmed: portal still shows ${current.date ? `${current.date} ${current.time}` : 'no appointment'}` +
      ` (response HTTP ${result.status}, page "${result.title}"${result.message ? `, message: ${result.message}` : ''})`
    );
    return null;
  }

}
