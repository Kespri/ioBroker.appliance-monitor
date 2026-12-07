# Older changes

### 0.19.0

- Energy counter checks the end: a rising counter after lost power messages (weak radio) means the device is still
  running; after radio silence "finished" waits for the next message (at most 30 min)

Older changes: [CHANGELOG_OLD.md](CHANGELOG_OLD.md)


### 0.18.3

- HTML list: own CSS has its own checkbox "deliver own style" and works without the built-in style; the rules the buttons and search need are always delivered

### 0.18.2

- HTML list: double braces are kept apart, vis-2 reads them as binding and removed one (search and sorting did not start, own CSS with nested blocks broke)

### 0.18.1

- HTML list: search and sorting now also work in vis-2 (started by an inline handler instead of a script element, which vis-2 does not run in bound values)

### 0.18.0

- HTML list (stats.historyHtml) brings its own style, set in tab Allgemein (colours, font size and style, lines, row height, padding, alignment, own CSS); filter buttons All / Completed / Aborted, search field and sorting by clicking the column titles; new column End, columns can be shown or hidden; tab Allgemein split into collapsible sections, table settings moved there from tab Texte

### 0.17.3

- Tab Wörter & Einheiten: sections can be collapsed like the other tabs

### 0.17.2

- Tabs Sprachausgabe and Texte: sections can be collapsed like in Nachrichten, sub-headings Anwesenheit and Spaltennamen

### 0.17.1

- Checkbox "Pro Ereignis einstellen" renamed to "Erweiterte Einstellungen" (the sub-heading already says Pro Ereignis); settings per event switch to one column below 800 px available width (based on the space, not on the window); tables (recipients, Echos) shown as cards below 900 px width; checkboxes SayIt and quiet time get their own line when space is short

### 0.17.0

- Tab Nachrichten: each service is a collapsible section (also Gestaltung, quiet time and own datapoint), with sub-headings inside

### 0.16.3

- Settings per event: no gaps between the rows, a little more space inside each row

### 0.16.2

- Settings per event: stripes with equal height, no shading at the edges

### 0.16.1

- Pushover, Pushsafer, ntfy: settings per event as a striped list, one row per event with its name

### 0.16.0

- Pushover, Pushsafer and ntfy: clearer settings page - general priority (Pushover also sound and time to live), settings per event only with the checkbox "Pro Ereignis einstellen", recipient table at the top; existing settings are taken over unchanged

### 0.15.0

- Alexa groups (e.g. "Haus"): spoken on every Echo of the group with the volume of the row (alexa2 applies it only to the first Echo otherwise), Echos with an own row keep their settings, each Echo speaks once; Pushover: time to live per event

### 0.14.0

- Switches outputs.* per service and per named recipient (vis, Alexa routines, scripts); appliances without measuring plug via a status datapoint (template HomeConnect), optional remaining time from the appliance

### 0.13.0

- New message services: Pushsafer (device/group, sound, priority per event) and ntfy (ntfy-client: topic per row, priority per event, Markdown)

### 0.12.3

- Layout hint in its own box

### 0.12.2

- "Nur für Geräte": new option "Alle" (default), empty selections become "Alle"; Pushover sounds as selection list; shorter hints in the recipient tables

### 0.12.1

- Recipient tables: clearer column names ("Nur für" = appliances, Pushover devices, name only for overview and log)

### 0.12.0

- Message layout: header line with optional separator, emoji per event, *bold* converted per service (Telegram/Pushover/E-Mail HTML, Discord markdown, plain text for Signal/Matrix), e-mail as HTML with a table; speech without stars and emojis

### 0.11.2

- "Nur Geräte": old empty text becomes an empty list (no empty entry in the selection); no more "DB closed" errors after the settings are adapted on update

### 0.11.1

- Fix: old single recipient was not converted into the table when updating (js-controller adds the empty table first); old fields are removed after the conversion; "Nur Geräte" is now a multiple selection list

### 0.11.0

- Several recipients per message service: one table per service (name, instance, recipient, only for some devices); WhatsApp/Signal: one instance per person; e-mail: one mail per recipient; old settings are converted automatically; Pushover: priority (-2 to 2, 2 = emergency with retry) and sound per event

### 0.10.2

- [Einfügen] and "Alle Vorschläge übernehmen" save the whole page (unsaved changes are kept) – no warning or lock needed; also works for a new device. Fix: "zuerst speichern" hint stayed after saving

### 0.10.1

- Fix: [Einfügen] and "Alle Vorschläge übernehmen" did not fill the fields (spinner kept turning); they now save directly and reload the page; [Einfügen] links under the thresholds removed

### 0.10.0

- Suggestions for all optional datapoints (energy counter, switch, reachability) from the device of the power datapoint; [Einfügen] link per field (datapoints and thresholds); "Alle Vorschläge übernehmen" also under datapoints; fix: settings page no longer counts as changed when opened

### 0.9.1

- Fix: hint under the reachability field was missing for never saved fields

### 0.9.0

- Power outage: reachability datapoint (UNREACH, online, alive ...) and adapter downtime interrupt the run instead of a false end; status interrupted, maximum duration (default 720 min, 0 = off), messages "power outage" / "power back"

### 0.8.0

- Learning run (button or control.learn): records one program and suggests all thresholds at once; button "Discard suggestions"; switch "Automatic suggestions" in tab General

### 0.7.0

- Own quiet time for messages; optionally send speech/messages after the quiet time (latest per device, outdated ones dropped, no reminders, survives restarts)

### 0.6.7

- Presence field: short title, hint explains true or number above 0

### 0.6.6

- All tabs use the same field layout: bright titles, hint lines, columns 4/2/1 or 2/1 at the same widths

### 0.6.5

- Field titles bright and semi-bold, more space between rows, empty hint lines; shorter speech labels; Texts tab laid out like the device texts

### 0.6.4

- Datapoint titles without examples; all hints at the same distance below their field

### 0.6.3

- All device fields switch to one column at the same width; texts full width

### 0.6.2

- Device settings: speech left, message right; responsive columns (4/2/1)

### 0.6.1

- Device settings with section headers, help texts closer to their fields

### 0.6.0

- Pause (plug switched off or control.pause), status paused/aborted, "end finished status" automatic/manual, reminders per device, summary.anyFinished/finishedNames, lastEvent

### 0.5.0

- stats.history renamed to stats.historyJson, new stats.historyTable for vis table widgets, number of runs configurable (default 50)

### 0.4.1

- Clearer help box on the words tab

### 0.4.0

- Currency: empty = currency sign from the ioBroker system settings

### 0.3.9

- Smaller gap below the expanded device

### 0.3.8

- Bottom line of the device list no longer darkened by the shadow

### 0.3.7

- Same line colour in light and dark theme

### 0.3.6

- Blue line below the expanded device

### 0.3.5

- Clearer device layout, tab order changed

### 0.3.4

- Field hints and placeholder box in the same size as the other help texts

### 0.3.3

- Threshold fields visible again; default per device type shown below each field

### 0.3.2

- Shorter labels, defaults shown per device type, placeholder box

### 0.3.1

- Suggestion hints and button visible inside the device list

### 0.3.0

- Threshold suggestions from measured data (states + hints in the settings, apply button)

### 0.2.1

- Neutral labels: speech output / text message

### 0.2.0

- Configurable words/units, raw placeholders, separate speech and message texts, global default texts

### 0.1.4

- Status and summary texts configurable

### 0.1.3

- jsonConfig: i18n flag

### 0.1.2

- Clearer device settings

### 0.1.1

- Create summary objects before devices

### 0.1.0

- First private version
