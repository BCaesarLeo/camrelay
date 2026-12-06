-- session.applescript: the kiosk's own Capture One session, for a photo that is not in any session open
-- in Capture One (shot before the session was opened, or the kiosk is not fed by Capture One at all).
-- Makes the session the first time, opens it when it is closed, and answers its Capture folder.
--
--   osascript session.applescript <folder to keep it in> <session name>
on run argv
	set parentFolder to item 1 of argv
	set sessionName to item 2 of argv
	set docName to sessionName & ".cosessiondb"
	set dbPath to parentFolder & "/" & sessionName & "/" & docName
	set dbThere to (do shell script "test -e " & quoted form of dbPath & " && echo yes || echo no") is "yes"
	set dbFile to POSIX file dbPath
	with timeout of 120 seconds
		tell application "Capture One"
			if not (exists document docName) then
				if dbThere then
					open dbFile
				else
					make new document with properties {name:sessionName, path:parentFolder, kind:session}
				end if
				set waited to 0
				repeat while not (exists document docName) and waited < 30
					delay 0.5
					set waited to waited + 0.5
				end repeat
			end if
			if not (exists document docName) then return "NOSESSION"
			set capturePath to POSIX path of ((captures of document docName) as text)
			return "OK" & tab & capturePath
		end tell
	end timeout
end run
