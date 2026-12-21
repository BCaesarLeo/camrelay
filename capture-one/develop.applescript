-- develop.applescript: the kiosk's "Enhance". Develops one photo in Capture One with the event look
-- and exports it as a full-size JPEG. Called by server/enhance/captureone.ts:
--
--   osascript develop.applescript <camera file> <export folder> <sub folder> <recipe name>
--             <JPEG quality> <sharpening for camera JPEGs> <seconds to wait for the photo> <style> [<style> ...]
--
-- The photo must be in a session that is open in Capture One (the session being shot into, or the
-- kiosk's own, see session.applescript). The Styles go on once: a photo that already has them is
-- exported as it looks now, so what the photographer changed by hand in Capture One is kept, and
-- a skin retouch Style is never laid over an earlier one (the export would keep the first).
--
-- White balance for RAW files comes from the kiosk's look folder, storage/look/ (not in git: the values
-- belong to one room and its light). This file is read for every photo, so a change there shows on the
-- next shot, with no restart:
--   wb.txt         kelvin on line 1, tint on line 2: shots taken without flash
--   wb-flash.txt   the same, for shots whose flash fired
--   wb-follow.txt  the value in wb.txt follows the room's light through the day (see follow_light.py)
-- Where a file is missing those shots keep the camera's own white balance.
-- JPEGs already have the camera's white balance baked in. Optional jpeg.txt is scoped to
-- one capture folder. Lines: absolute folder, temperature, tint, saturation, highlights, shadows,
-- and optionally exposure in stops (a seventh line; shots taken in dim room light without lamps).
-- An eighth line, a face brightness (Lab L, about 60), makes the exposure per photo: jpeg_exposure.py
-- measures the faces in the camera's file and moves them toward that level (line 7 is then the value
-- for a photo without faces).
-- jpeg-groups.tsv (optional) holds one family's values for each of its photos: name without extension,
-- temperature, tint, exposure, highlights, tab-separated. A photo listed there gets those in place of
-- the four in jpeg.txt (editing a day family by family: the same values on every photo of a family).
--
-- Answers one line: "OK <tab> session <tab> applied|kept <tab> kelvin <tab> exposure", or "NOTFOUND".
on run argv
	set srcPath to item 1 of argv
	set outRoot to item 2 of argv
	set subFolder to item 3 of argv
	set recipeName to item 4 of argv
	set jpegQuality to (item 5 of argv) as integer
	set jpegSharpen to (item 6 of argv) as real
	set waitSeconds to (item 7 of argv) as real
	set styleNames to {}
	if (count of argv) > 7 then set styleNames to items 8 thru -1 of argv
	set outFolder to POSIX file outRoot

	-- folder and name (without extension) of the camera file
	set AppleScript's text item delimiters to "/"
	set pathParts to text items of srcPath
	set fileName to last item of pathParts
	set srcDir to (items 1 thru -2 of pathParts) as text
	-- the kiosk's folder: this file is <kiosk>/capture-one/develop.applescript
	set kioskDir to ""
	try
		set kioskDir to (items 1 thru -3 of (text items of (POSIX path of (path to me)))) as text
	end try
	set AppleScript's text item delimiters to "."
	set nameParts to text items of fileName
	if (count of nameParts) > 1 then
		set stem to (items 1 thru -2 of nameParts) as text
	else
		set stem to fileName
	end if
	set AppleScript's text item delimiters to ""

	set lookDir to kioskDir & "/storage/look"
	set wbKelvin to 0
	set wbTint to 0
	set flashKelvin to 0
	set flashTint to 0
	set roomWB to my whiteBalance(lookDir & "/wb.txt")
	set roomSet to (roomWB is not missing value)
	if roomSet then set {wbKelvin, wbTint} to roomWB
	set flashWB to my whiteBalance(lookDir & "/wb-flash.txt")
	set flashSet to (flashWB is not missing value)
	if flashSet then set {flashKelvin, flashTint} to flashWB
	set followOn to false
	try
		read POSIX file (lookDir & "/wb-follow.txt")
		set followOn to true
	end try
	-- whose white balance this development set: "camera" (left as shot), "room" or "flash"
	set lightKind to "camera"

	-- the look for a camera JPEG, read once (and, with an eighth line in jpeg.txt, its own exposure)
	set jpegLookNow to missing value
	if fileName ends with ".jpg" or fileName ends with ".jpeg" then
		set jpegLookNow to my readJpegLook(lookDir & "/jpeg.txt", srcDir)
		if jpegLookNow is not missing value then
			if (count of jpegLookNow) > 6 then set jpegLookNow to my ownExposure(jpegLookNow, kioskDir, srcPath)
			set jpegLookNow to my groupLook(jpegLookNow, lookDir & "/jpeg-groups.tsv", stem)
		end if
	end if

	with timeout of 180 seconds
		tell application "Capture One"
			-- 1. find the photo: the collection that shows its folder, in any open session
			set theVariant to missing value
			set theDoc to missing value
			set waited to 0
			repeat
				repeat with d in documents
					repeat with c in collections of d
						set collFolder to folder of c
						if collFolder is not missing value then
							set collPath to POSIX path of (collFolder as text)
							if collPath ends with "/" then set collPath to text 1 thru -2 of collPath
							if collPath is srcDir then
								repeat with v in (every variant of c whose name is stem)
									if (path of parent image of v) is srcPath then
										set theVariant to contents of v
										set theDoc to contents of d
										exit repeat
									end if
								end repeat
							end if
						end if
						if theVariant is not missing value then exit repeat
					end repeat
					if theVariant is not missing value then exit repeat
				end repeat
				if theVariant is not missing value or waited ≥ waitSeconds then exit repeat
				delay 0.5
				set waited to waited + 0.5
			end repeat
			if theVariant is missing value then return "NOTFOUND"

			-- 2. the look, once. "SR 3 ..." is the skin retouch group: one of them at most.
			set have to styles of theVariant
			set hasSkin to false
			repeat with h in have
				if (h as text) starts with "SR 3" then set hasSkin to true
			end repeat
			set styled to "kept"
			repeat with s in styleNames
				set styleName to s as text
				set skipIt to (have contains styleName)
				if styleName starts with "SR 3" and hasSkin then set skipIt to true
				-- The look since 2026-12-06 (the photographer on that morning's test shots: "he's too red", and
				-- green with the camera on auto): the smart Style is not applied (it moved tint and exposure
				-- differently on every frame), and the grade keeps its contrast curve but not its rose tint
				-- (colour curves back to straight, saturation 10 in place of 20).
				if styleName starts with "SR 1" then set skipIt to true
				if not skipIt then
					apply style (layer 1 of theVariant) named styleName
					set styled to "applied"
				end if
			end repeat
			-- after the last Style: a later Style puts the earlier ones' values back
			if styled is "applied" then
				set g to adjustments of theVariant
				repeat with cv in {red curve of g, green curve of g, blue curve of g}
					repeat with p in (every curve point of cv)
						set amount of p to (brightness of p)
					end repeat
				end repeat
				set saturation of g to 10
				if fileName ends with ".jpg" or fileName ends with ".jpeg" then
					set jpegLook to jpegLookNow
					if jpegLook is not missing value then
						set temperature of g to item 1 of jpegLook
						set tint of g to item 2 of jpegLook
						set saturation of g to item 3 of jpegLook
						set highlight adjustment of g to item 4 of jpegLook
						set shadow recovery of g to item 5 of jpegLook
						if (count of jpegLook) > 5 then set exposure of g to item 6 of jpegLook
					end if
				end if
				-- White balance, RAW files only. One value for every shot in the same light, in place of the
				-- camera's (2026-12-06: its auto white balance jumped from about 3,600 K to 4,550 K for one
				-- family and back, and the grey wall turned yellow in those three frames). Flash is daylight-
				-- coloured and a room is not, so a shot whose flash fired has its own value (the same day,
				-- when the flash was switched on: "your cooling them off too much now").
				try
					if not (fileName ends with ".jpg" or fileName ends with ".jpeg") then
						set flashFired to false
						try
							set flashFired to (((EXIF flash mode of parent image of theVariant) as text) starts with "On")
						end try
						if flashFired then
							if flashSet then
								set temperature of g to flashKelvin
								set tint of g to flashTint
								set lightKind to "flash"
							end if
						else if roomSet then
							set temperature of g to wbKelvin
							set tint of g to wbTint
							set lightKind to "room"
						end if
					end if
				end try
				-- "lets not crop or level anything" (the photographer, same morning): Capture One was cropping
				-- new captures around a face (776x517, 749x500, 3051x2034 of 6000x4000) and, with Auto
				-- Alignment on, rotating them. Back to the whole frame, unrotated.
				try
					if (rotation of g) is not 0 then set rotation of g to 0
					set dims to dimensions of parent image of theVariant
					set fullW to (item 1 of dims) as integer
					set fullH to (item 2 of dims) as integer
					set cw to crop width of theVariant
					set ch to crop height of theVariant
					if not ((cw = fullW and ch = fullH) or (cw = fullH and ch = fullW)) then
						set crop of theVariant to {fullW / 2, fullH / 2, fullW, fullH}
					end if
				end try
			end if
			-- A camera JPEG whose folder has a look in jpeg.txt gets those values every time, also when it arrived
			-- with the Styles already on it: Capture One hands a new capture the adjustments of an earlier one
			-- (2026-12-20: 73 of 79 shots came in "kept" with the first shot's values, and a change in jpeg.txt
			-- never reached them).
			if styled is "kept" and (fileName ends with ".jpg" or fileName ends with ".jpeg") then
				set jpegLook to jpegLookNow
				if jpegLook is not missing value then
					set g to adjustments of theVariant
					set temperature of g to item 1 of jpegLook
					set tint of g to item 2 of jpegLook
					set saturation of g to item 3 of jpegLook
					set highlight adjustment of g to item 4 of jpegLook
					set shadow recovery of g to item 5 of jpegLook
					if (count of jpegLook) > 5 then set exposure of g to item 6 of jpegLook
				end if
			end if
			-- Capture One leaves a camera JPEG unsharpened (0); a RAW file has its own default
			set a to adjustments of theVariant
			set sharpNow to sharpening amount of a
			if sharpNow < 1 then set sharpening amount of a to jpegSharpen

			-- 3. export: full size, sRGB, into the kiosk's folder
			tell theDoc
				if not (exists recipe recipeName) then make new recipe with properties {name:recipeName}
				tell recipe recipeName
					set output format to JPEG
					set JPEG quality to jpegQuality
					set color profile to "sRGB Color Space Profile"
					set scaling method to Fixed
					set scaling unit to percent
					set primary scaling value to 100
					-- the folder first: Capture One drops "custom location" while no folder is set
					set root folder location to outFolder
					set root folder type to custom location
					set output sub folder to subFolder
					set existing files to overwrite
					set sharpening to no output sharpening
					-- the whole frame goes out whatever crop the photo carries in Capture One
					set export crop method to ignore
				end tell
			end tell
			process theVariant recipe recipeName

			set kelvin to temperature of a
			set exposureNow to exposure of a
			set answer to "OK" & tab & (name of theDoc) & tab & styled & tab & kelvin & tab & exposureNow
		end tell
	end timeout
	-- 4. with wb-follow.txt in the look folder, a new room-light photo's export is read (never changed) so the
	-- value in wb.txt can follow the room's light: follow_light.py, about half a second. Whatever happens
	-- there, the photo is done.
	if followOn and lightKind is "room" then
		try
			do shell script my followCommand(kioskDir, outRoot & "/" & subFolder, lookDir, kelvin)
		end try
	end if
	return answer
end run

-- the shell line that runs follow_light.py on one job's export: 40 seconds at most, its report goes to the log
on followCommand(kioskDir, jobFolder, lookDir, kelvin)
	return "/usr/bin/perl -e 'alarm shift; exec @ARGV' 40 " & quoted form of (kioskDir & "/face/venv/bin/python") & " " & quoted form of (kioskDir & "/capture-one/follow_light.py") & " --wait-dir " & quoted form of jobFolder & " --look " & quoted form of lookDir & " --kelvin " & quoted form of (kelvin as text) & " >> /tmp/cam-light.log 2>/dev/null"
end followCommand

-- {kelvin, tint} from a file of the look folder (kelvin on line 1, tint on line 2), or missing value when
-- the file is not there or does not hold two plausible numbers
on whiteBalance(f)
	try
		set t to read POSIX file f
		set k to (paragraph 1 of t) as real
		set n to (paragraph 2 of t) as real
		if k ≥ 2000 and k ≤ 10000 and n ≥ -30 and n ≤ 30 then return {k, n}
	end try
	return missing value
end whiteBalance

on readJpegLook(f, srcDir)
	try
		set linesIn to paragraphs of (read POSIX file f as «class utf8»)
		if item 1 of linesIn is not srcDir then return missing value
		set k to (item 2 of linesIn) as real
		set t to (item 3 of linesIn) as real
		set s to (item 4 of linesIn) as real
		set hi to (item 5 of linesIn) as real
		set sh to (item 6 of linesIn) as real
		if k < 2000 or k > 10000 or t < -30 or t > 30 then return missing value
		repeat with x in {s, hi, sh}
			if x < -100 or x > 100 then return missing value
		end repeat
		try
			if (count of linesIn) > 6 then
				set ex to (item 7 of linesIn) as real
				if ex ≥ -2 and ex ≤ 2 then
					try
						set faceL to (item 8 of linesIn) as real
						if faceL ≥ 40 and faceL ≤ 75 then return {k, t, s, hi, sh, ex, faceL}
					end try
					return {k, t, s, hi, sh, ex}
				end if
			end if
		end try
		return {k, t, s, hi, sh}
	end try
	return missing value
end readJpegLook

-- the look with this photo's own line of jpeg-groups.tsv, where it has one
on groupLook(look, f, stem)
	try
		set found to do shell script "/usr/bin/awk -F'\\t' -v s=" & quoted form of stem & " '$1==s{print $2 \"|\" $3 \"|\" $4 \"|\" $5; exit}' " & quoted form of f & " 2>/dev/null"
		if found is "" then return look
		set AppleScript's text item delimiters to "|"
		set parts to text items of found
		set AppleScript's text item delimiters to ""
		set k to (item 1 of parts) as real
		set t to (item 2 of parts) as real
		set ex to (item 3 of parts) as real
		set hi to (item 4 of parts) as real
		if k ≥ 1000 and k ≤ 10000 and t ≥ -30 and t ≤ 30 and ex ≥ -2 and ex ≤ 2 and hi ≥ -100 and hi ≤ 100 then return {k, t, item 3 of look, hi, item 5 of look, ex}
	on error
		set AppleScript's text item delimiters to ""
	end try
	return look
end groupLook

-- {kelvin, tint, saturation, highlights, shadows, exposure} with the exposure and highlights this photo
-- needs for its faces (jpeg_exposure.py, a quarter of a second; 15 seconds at most). Whatever goes wrong
-- there, the values of jpeg.txt stand.
on ownExposure(look, kioskDir, srcPath)
	set base to items 1 thru 6 of look
	try
		set cmd to "/usr/bin/perl -e 'alarm shift; exec @ARGV' 15 " & quoted form of (kioskDir & "/face/venv/bin/python") & " " & quoted form of (kioskDir & "/capture-one/jpeg_exposure.py") & " " & quoted form of srcPath & " " & (item 6 of look) & " " & (item 4 of look) & " " & (item 7 of look) & " 2>/dev/null"
		set answer to do shell script cmd
		set AppleScript's text item delimiters to tab
		set parts to text items of answer
		set AppleScript's text item delimiters to ""
		set ex to (item 1 of parts) as real
		set hi to (item 2 of parts) as real
		if ex ≥ -2 and ex ≤ 2 and hi ≥ -100 and hi ≤ 100 then return {item 1 of look, item 2 of look, item 3 of look, hi, item 5 of look, ex}
	on error
		set AppleScript's text item delimiters to ""
	end try
	return base
end ownExposure
