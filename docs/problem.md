# Problem analysis

Synclith was made for a situation that is common in business applications. This page describes it, shows where the time
goes, and explains why simpler measures fall short. The figures describe a typical case. They are not measurements.

## The situation

A Vue.js application needs 10 to 15 sets of reference data: classifiers, statuses, categories,
settings, lists of values. Practically every page uses them, so loading them page by page does not
help. The application requests each set separately

- after every sign-in,
- whenever it is opened or reloaded,
- after certain user actions.

Each request is small and cheap. Together they take about one to two seconds.

## Where the time goes

The requests run in parallel, so their times do not simply add up. What makes them slow together is:

| Cause                       | Effect                                                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Round trips                 | Nothing can be shown before at least one full round trip, whatever the amount of data.                                       |
| Connection limits           | With HTTP/1.1, browsers send at most six requests per origin at a time. Fifteen requests take three rounds.                  |
| The slowest request decides | The interface waits for all of them. With 15 requests, a delay that hits 5% of requests hits 54% of page loads (1 − 0.95¹⁵). |
| Repeated overhead           | Authentication, session lookup, connection from the pool and serialization happen 15 times.                                  |

None of this depends on whether the data has changed. In the normal case it has not, and the whole
effort reproduces what the browser already had a moment ago.

So the problem is not that a request is slow. The application has no way to keep what it has
received, and no way to find out whether it is still valid.

## Why simpler measures fall short

These are reasonable, and some are worth doing regardless. Each solves one part.

**One endpoint for everything** removes the waiting for connections and the repeated overhead. It
still transfers everything every time, still costs a round trip before anything is visible, and
turns the change of one entry into a download of all lists.

**`ETag` with `If-None-Match`** avoids transferring unchanged data. It still takes one request per
dataset, and the interface still waits for the answers.

**`Cache-Control: max-age`** avoids requests, at the price of not noticing changes until the time is
up. For a tax rate no value is right. The HTTP cache is also shared by everybody who uses the browser
profile, and an application cannot reliably clear it on sign-out.

**`localStorage` behind the store** makes the second start fast and raises every question the rest of
this documentation deals with: when is a copy outdated, whose copy is it, what if two tabs write,
what if an old answer arrives late?

## What a solution has to do

Loading, keeping, verifying and updating have to become separate steps:

1. Show what is there, at once.
2. Ask one small question: are these versions still current?
3. Download only what is not.
4. Learn about later changes without asking.
5. Notice when step 4 has failed.
6. Never let a critical decision depend on steps 1 to 5. The server checks again.

[Architecture](architecture.md) describes how Synclith does this.

## Target values

We propose these targets for an application like this one. They follow from the design and can be verified with the [method for your own system](benchmarks.md#measuring-your-own-system).

| Measure                                       | Today, typically  | Proposed target                                                     |
| --------------------------------------------- | ----------------- | ------------------------------------------------------------------- |
| Waiting for reference data with a valid cache | 1 to 2 s          | under 50 ms, no request before the data is visible                  |
| First load, nothing cached                    | 1 to 2 s          | one request; time of one round trip plus the slowest database query |
| Reference data requests per repeated sign-in  | 10 to 15          | 1                                                                   |
| Data transferred if nothing changed           | everything        | under 2 kB                                                          |
| Time from commit to updated interface         | next full load    | under 2 s with a connection, under 35 s without                     |
| Server CPU for a repeated load                | 10 to 15 requests | under 10% of today                                                  |
