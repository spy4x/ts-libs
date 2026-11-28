# Sources of the recorded third-party fixtures

The other files in this folder are recorded from our own Stalwart and Radicale servers or written
by hand. These two are real client exports copied from other projects' test suites.

`outlook-exchange-recorded.ics` is a Microsoft Exchange Server 2010 export from
[PuloV/ics-golang](https://github.com/PuloV/ics-golang), path `testCalendars/outlook.ics` at
commit `a3394d3bcadefcdffe080328c4a99e8a191e0140`, under the MIT licence, "Copyright (c) 2014
Йордан Пулов". The published file has LF line endings; we converted them to CRLF, the line ending
RFC 5545 requires and every fixture here must have, and changed nothing else. The published bytes
have SHA-256 `09fdfca13b8a2966e41896d91f68385ed09316b09b11f3a33cabe76f70f2cbc2`.

`thunderbird-recorded.ics` is a Mozilla Thunderbird export from
[collective/icalendar](https://github.com/collective/icalendar), path
`src/icalendar/tests/calendars/alarm_thunderbird_future.ics` at commit
`681c064dc8966db1a231939145ac7d8483cde3b4`, under the BSD-2-Clause licence, "Copyright (c)
2012-2013, Plone Foundation". It is byte for byte as published, CRLF line endings included.
