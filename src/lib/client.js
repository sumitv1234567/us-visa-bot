import fetch from "node-fetch";
import * as cheerio from 'cheerio';
import { log } from './utils.js';
import { getBaseUri } from './config.js';

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12
};

// Parses "Consular Appointment: 10 January, 2028, 07:45 Vancouver local time ..."
export function parseAppointmentText(text) {
  const m = text && text.match(/(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4}),?\s+(\d{1,2}:\d{2})/);
  if (!m) return null;
  const month = MONTHS[m[2].toLowerCase()];
  if (!month) return null;
  const pad = n => String(n).padStart(2, '0');
  return { date: `${m[3]}-${pad(month)}-${pad(m[1])}`, time: m[4] };
}

// Common headers
const COMMON_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36',
  'Accept-Encoding': 'gzip, deflate, br',
  'Connection': 'keep-alive',
  'Cache-Control': 'no-store'
};

export class VisaHttpClient {
  constructor(locale, email, password) {
    this.baseUri = getBaseUri(locale);
    this.email = email;
    this.password = password;
  }

  // Public API methods
  async login() {
    log('Logging in');

    const anonymousHeaders = await this._anonymousRequest(`${this.baseUri}/users/sign_in`)
      .then(response => this._extractHeaders(response));

    const loginData = {
      'utf8': '✓',
      'user[email]': this.email,
      'user[password]': this.password,
      'policy_confirmed': '1',
      'commit': 'Sign In'
    };

    return this._submitForm(`${this.baseUri}/users/sign_in`, anonymousHeaders, loginData)
      .then(res => ({
        ...anonymousHeaders,
        'Cookie': this._extractRelevantCookies(res)
      }));
  }

  async checkAvailableDate(headers, scheduleId, facilityId) {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment/days/${facilityId}.json?appointments[expedite]=false`;
    
    return this._jsonRequest(url, headers)
      .then(data => data.map(item => item.date));
  }

  async checkAvailableTime(headers, scheduleId, facilityId, date) {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment/times/${facilityId}.json?date=${date}&appointments[expedite]=false`;
    
    return this._jsonRequest(url, headers)
      .then(data => data['business_times'][0] || data['available_times'][0]);
  }

  async book(headers, scheduleId, facilityId, date, time) {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment`;

    const bookingHeaders = await this._anonymousRequest(url, headers)
      .then(response => this._extractHeaders(response));

    const bookingData = {
      'utf8': '✓',
      'authenticity_token': bookingHeaders['X-CSRF-Token'],
      'confirmed_limit_message': '1',
      'use_consulate_appointment_capacity': 'true',
      'appointments[consulate_appointment][facility_id]': facilityId,
      'appointments[consulate_appointment][date]': date,
      'appointments[consulate_appointment][time]': time,
      'appointments[asc_appointment][facility_id]': '',
      'appointments[asc_appointment][date]': '',
      'appointments[asc_appointment][time]': ''
    };

    const res = await this._submitFormWithRedirect(url, bookingHeaders, bookingData);
    const html = await res.text();
    const $ = cheerio.load(html);

    return {
      status: res.status,
      finalUrl: res.url,
      title: $('title').text().replace(/\s+/g, ' ').trim(),
      message: this._pageMessage($),
      limitReached: this._isLimitReached($)
    };
  }

  // Reads the current consular appointment from the account page.
  // Returns { date: 'YYYY-MM-DD', time: 'HH:MM', text } when one is booked,
  // { date: null, time: null, text: '' } when the account page loaded but has no appointment yet,
  // or null if the page couldn't be read.
  async getCurrentAppointment(headers) {
    const $ = await this._htmlRequest(`${this.baseUri}/account`, headers);
    const appt = $('.consular-appt').first();
    if (!appt.length) {
      // A logged-in account page links to the schedule; without an appointment block nothing is booked yet.
      return $('a[href*="/schedule/"]').length ? { date: null, time: null, text: '' } : null;
    }
    const text = appt.text().replace(/\s+/g, ' ').trim();
    const parsed = parseAppointmentText(text);
    return parsed ? { ...parsed, text } : null;
  }

  // Lists the schedule IDs linked from the account page (one per application).
  async getScheduleIds(headers) {
    const $ = await this._htmlRequest(`${this.baseUri}/account`, headers);
    const ids = $('a[href*="/schedule/"]')
      .map((i, a) => ($(a).attr('href').match(/\/schedule\/(\d+)\//) || [])[1])
      .get()
      .filter(Boolean);
    return [...new Set(ids)];
  }

  // Checks whether the reschedule page is usable or shows "Limit Reached".
  async getRescheduleStatus(headers, scheduleId) {
    const $ = await this._htmlRequest(`${this.baseUri}/schedule/${scheduleId}/appointment`, headers);
    const limitReached = this._isLimitReached($);
    return {
      allowed: !limitReached,
      message: limitReached ? this._pageMessage($) : null
    };
  }

  // Private request methods
  async _anonymousRequest(url, headers = {}) {
    return fetch(url, {
      headers: {
        "User-Agent": "",
        "Accept": "*/*",
        "Accept-Encoding": "gzip, deflate, br",
        "Connection": "keep-alive",
        ...headers
      }
    });
  }

  async _jsonRequest(url, headers = {}) {
    return fetch(url, {
      headers: {
        ...headers,
        "Accept": "application/json",
        "X-Requested-With": "XMLHttpRequest"
      },
      cache: "no-store"
    })
      .then(r => r.json())
      .then(r => this._handleErrors(r));
  }

  async _htmlRequest(url, headers = {}) {
    const res = await fetch(url, {
      headers: {
        ...headers,
        "Accept": "text/html"
      },
      cache: "no-store"
    });
    return cheerio.load(await res.text());
  }

  async _submitForm(url, headers = {}, formData = {}) {
    return fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
      },
      body: new URLSearchParams(formData)
    });
  }

  async _submitFormWithRedirect(url, headers = {}, formData = {}) {
    return fetch(url, {
      method: "POST",
      redirect: "follow",
      headers: {
        ...headers,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams(formData)
    });
  }

  // Private utility methods
  async _extractHeaders(res) {
    const cookies = this._extractRelevantCookies(res);
    const html = await res.text();
    const $ = cheerio.load(html);
    const csrfToken = $('meta[name="csrf-token"]').attr('content');

    return {
      ...COMMON_HEADERS,
      "Cookie": cookies,
      "X-CSRF-Token": csrfToken,
      "Referer": this.baseUri,
      "Referrer-Policy": "strict-origin-when-cross-origin"
    };
  }

  _extractRelevantCookies(res) {
    const parsedCookies = this._parseCookies(res.headers.get('set-cookie'));
    return `_yatri_session=${parsedCookies['_yatri_session']}`;
  }

  _parseCookies(cookies) {
    const parsedCookies = {};

    cookies.split(';').map(c => c.trim()).forEach(c => {
      const [name, value] = c.split('=', 2);
      parsedCookies[name] = value;
    });

    return parsedCookies;
  }

  _isLimitReached($) {
    const title = $('title').text();
    const body = $('body').text();
    return /Limit Reached/i.test(title) || /maximum allowable number of appointment/i.test(body);
  }

  // Best-effort extraction of the page's flash/error message (or limit notice).
  _pageMessage($) {
    const limit = $('body').text().replace(/\s+/g, ' ')
      .match(/You have reached the maximum allowable number[^.]*/i);
    if (limit) return limit[0].trim();

    const flash = $('.flash, .alert, .error, [class*="flash"], [class*="error"], [class*="notice"]')
      .map((i, el) => $(el).text().replace(/\s+/g, ' ').trim())
      .get()
      .filter(Boolean);
    return flash.length ? flash.join(' | ').slice(0, 300) : null;
  }

  _handleErrors(response) {
    const errorMessage = response['error'];

    if (errorMessage) {
      throw new Error(errorMessage);
    }

    return response;
  }
}
