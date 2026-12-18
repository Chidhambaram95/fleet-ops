/**
 * Fleetops bank alert feed: a Google Apps Script for the Gmail account that
 * receives a company's bank alert mails.
 *
 * Every 15 minutes it finds new alert mails from the banks below and posts
 * them to Fleetops with the company's feed key. It only reads mail: it adds no
 * labels, deletes nothing and sends nothing. OTP and login mails are never
 * sent. A mail is sent in full only when Gmail confirms the bank's own
 * signature (DKIM) on it; any other mail claiming a bank sender is sent as
 * sender, subject and time only, so Fleetops lists it for a person to check
 * in Gmail and never reads it as a transaction. Fleetops reads each mail, keeps only the transaction details and
 * throws the mail text away.
 *
 * Settings (Project Settings > Script Properties), never in this code:
 *   FLEETOPS_URL  the feed address shown on the Bank alerts page
 *   FEED_KEY      the company's feed key (shown once on the Bank alerts page)
 *   START_DATE    first day to read, as 2026-12-01
 *
 * Install: paste this file and appsscript.json into a new Apps Script
 * project signed in as that Gmail, fill the settings, run checkKey once,
 * then run setup once. See README.md.
 */

var SENDERS = [
  'kvb-no.reply@kvb.bank.in',
  'alerts@hdfcbank.bank.in',
  'alerts@hdfcbank.net',
  'report@drivetrackplus.com'
];
var BATCH = 50;
var BODY_CHARS = 30000;
var WINDOW_DAYS = 3;
var OVERLAP_SECONDS = 24 * 60 * 60;
var TIME_BUDGET_MS = 4.5 * 60 * 1000;

// ------------------------------------------------------------ plain rules (tested in Fleetops)

/** Gmail search for the bank senders between two times (seconds since 1970). */
function buildQuery(afterSeconds, beforeSeconds) {
  return 'from:(' + SENDERS.join(' OR ') + ') after:' + Math.floor(afterSeconds) + ' before:' + Math.floor(beforeSeconds);
}

/** The sender's address in lower case, from "Name <address>" or a bare address. */
function senderAddress(from) {
  var match = /<([^>]+)>/.exec(from || '');
  return String(match ? match[1] : from || '').trim().toLowerCase();
}

/** True for OTP, token and login mails, which are never sent to Fleetops. */
function isOtpOrLogin(subject, body) {
  return /tokencode/i.test(subject || '') || /\bOTP\b|one[- ]time password/i.test(body || '');
}

/** The first second to read from: the saved cursor less a day's overlap, never before the start day (India time). */
function readFromSeconds(startDate, cursorSeconds) {
  var start = /^\d{4}-\d{2}-\d{2}$/.test(startDate || '') ? Date.parse(startDate + 'T00:00:00+05:30') / 1000 : NaN;
  if (isNaN(start)) throw new Error('START_DATE must look like 2026-12-01.');
  if (!cursorSeconds) return start;
  return Math.max(start, cursorSeconds - OVERLAP_SECONDS);
}

/**
 * True when Gmail's Authentication-Results header shows a passing DKIM
 * signature from the sender's own domain (or a subdomain of it), or a passing
 * DMARC check for that domain. A forged "From" can't pass either.
 */
function isSignedBySender(authResults, from) {
  var domain = senderAddress(from).split('@')[1] || '';
  if (!domain || !authResults) return false;
  var text = String(authResults).toLowerCase();
  var ownDomain = function (signer) {
    return signer === domain || signer.slice(-(domain.length + 1)) === '.' + domain;
  };
  var dkim = /dkim=pass[^;]*?header\.(?:i=[^@\s;]*@|d=)([a-z0-9.-]+)/g;
  var match;
  while ((match = dkim.exec(text))) {
    if (ownDomain(match[1])) return true;
  }
  var dmarc = /dmarc=pass[^;]*?header\.from=([a-z0-9.-]+)/.exec(text);
  return Boolean(dmarc && ownDomain(dmarc[1]));
}

/** What is posted for a mail whose bank signature didn't check out: no body. */
function unverifiedPayload(id, from, subject, date) {
  return { id: id, from: from, subject: subject, date: date.toISOString(), body: '', unverified: true };
}

/** What is posted for one mail: only what Fleetops needs to read it. */
function mailPayload(id, from, subject, date, body) {
  return {
    id: id,
    from: from,
    subject: subject,
    date: date.toISOString(),
    body: String(body || '').slice(0, BODY_CHARS)
  };
}

/** Splits a list into groups of at most `size`. */
function chunks(list, size) {
  var groups = [];
  for (var i = 0; i < list.length; i += size) groups.push(list.slice(i, i + size));
  return groups;
}

// ------------------------------------------------------------ Gmail and Fleetops

function settings_() {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('FLEETOPS_URL');
  var key = props.getProperty('FEED_KEY');
  var start = props.getProperty('START_DATE');
  if (!url || !key || !start) throw new Error('Fill FLEETOPS_URL, FEED_KEY and START_DATE in Script Properties.');
  return { props: props, url: url, key: key, start: start };
}

function post_(config, mails) {
  var response = UrlFetchApp.fetch(config.url, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + config.key },
    payload: JSON.stringify({ mails: mails }),
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code !== 200) throw new Error('Fleetops answered ' + code + ': ' + text);
  return JSON.parse(text);
}

/** Bank mails received in [after, before), oldest first, OTP and login mails left out. */
function mailsBetween_(afterSeconds, beforeSeconds) {
  var query = buildQuery(afterSeconds, beforeSeconds);
  var mails = [];
  for (var start = 0; ; start += 100) {
    var threads = GmailApp.search(query, start, 100);
    threads.forEach(function (thread) {
      thread.getMessages().forEach(function (message) {
        var seconds = message.getDate().getTime() / 1000;
        if (seconds < afterSeconds || seconds >= beforeSeconds) return;
        if (SENDERS.indexOf(senderAddress(message.getFrom())) < 0) return;
        var body = message.getPlainBody();
        if (isOtpOrLogin(message.getSubject(), body)) return;
        if (!isSignedBySender(message.getHeader('Authentication-Results'), message.getFrom())) {
          mails.push(unverifiedPayload(message.getId(), message.getFrom(), message.getSubject(), message.getDate()));
          return;
        }
        mails.push(mailPayload(message.getId(), message.getFrom(), message.getSubject(), message.getDate(), body));
      });
    });
    if (threads.length < 100) break;
  }
  mails.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  return mails;
}

/** Runs every 15 minutes: reads forward from the cursor a few days at a time until now or out of time. */
function runFeed() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    var began = Date.now();
    var config = settings_();
    var cursor = Number(config.props.getProperty('CURSOR') || 0);
    var from = readFromSeconds(config.start, cursor);
    var now = Math.floor(Date.now() / 1000);
    var totals = { sent: 0, saved: 0 };
    while (from < now && Date.now() - began < TIME_BUDGET_MS) {
      var to = Math.min(now, from + WINDOW_DAYS * 24 * 60 * 60);
      var mails = mailsBetween_(from, to);
      chunks(mails, BATCH).forEach(function (group) {
        var result = post_(config, group);
        totals.sent += group.length;
        totals.saved += result.saved || 0;
      });
      // Everything before `to` is in Fleetops now.
      config.props.setProperty('CURSOR', String(to));
      from = to;
    }
    console.log('Sent ' + totals.sent + ' mail(s); Fleetops saved ' + totals.saved + ' new transaction(s).');
  } finally {
    lock.releaseLock();
  }
}

/** Run once to check the address and key. Sends no mail. */
function checkKey() {
  var result = post_(settings_(), []);
  console.log(result.ok ? 'The key works.' : 'Unexpected answer: ' + JSON.stringify(result));
}

/** Run once to start the 15-minute timer. Running it again leaves one timer. */
function setup() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === 'runFeed') ScriptApp.deleteTrigger(trigger);
  });
  ScriptApp.newTrigger('runFeed').timeBased().everyMinutes(15).create();
  console.log('runFeed will run every 15 minutes.');
}

/** Run to stop the feed. */
function stop() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === 'runFeed') ScriptApp.deleteTrigger(trigger);
  });
  console.log('The feed is stopped.');
}

if (typeof module !== 'undefined') {
  module.exports = { SENDERS: SENDERS, buildQuery: buildQuery, senderAddress: senderAddress, isOtpOrLogin: isOtpOrLogin, isSignedBySender: isSignedBySender, unverifiedPayload: unverifiedPayload, readFromSeconds: readFromSeconds, mailPayload: mailPayload, chunks: chunks };
}
