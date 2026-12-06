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
	set AppleScript's text item delimiters to "."
	set nameParts to text items of fileName
	if (count of nameParts) > 1 then
		set stem to (items 1 thru -2 of nameParts) as text
	else
		set stem to fileName
	end if
	set AppleScript's text item delimiters to ""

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
				if not skipIt then
					apply style (layer 1 of theVariant) named styleName
					set styled to "applied"
				end if
			end repeat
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
				end tell
			end tell
			process theVariant recipe recipeName

			set kelvin to temperature of a
			set exposureNow to exposure of a
			return "OK" & tab & (name of theDoc) & tab & styled & tab & kelvin & tab & exposureNow
		end tell
	end timeout
end run
