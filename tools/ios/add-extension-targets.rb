#!/usr/bin/env ruby
# frozen_string_literal: true
#
# Add the three Screen Time extension targets to FreeRadicals.xcodeproj.
#
#   cd mobile/app/ios && ruby ../../../tools/ios/add-extension-targets.rb
#
# Hand-editing project.pbxproj is a bad idea; using the library CocoaPods uses
# to parse that same format is not the same thing. This script is the record of
# what was done to the project, and it is idempotent: a target that already
# exists is skipped, so it can be re-run after a merge mangles the file.
#
# It does NOT compile anything. See mobile/app/ios/README.md for what still has
# to be confirmed on a Mac.

require 'xcodeproj'

PROJECT = 'FreeRadicals.xcodeproj'
APP     = 'FreeRadicals'
GROUP   = 'group.com.freeradicals'
DEPLOY  = '15.1'

# name => [sources relative to ios/, needs the shared gate model?]
EXTENSIONS = {
  'ShieldConfiguration'   => ['ShieldConfiguration/ShieldConfigurationExtension.swift', false],
  'ShieldAction'          => ['ShieldAction/ShieldActionExtension.swift',               false],
  'DeviceActivityMonitor' => ['DeviceActivityMonitor/GateMonitorExtension.swift',       true],
}
SHARED = ['FreeRadicals/GateState.swift', 'FreeRadicals/SelectionStore.swift',
          'FreeRadicals/Shield.swift']

# The app's own Swift, which the React Native template's project does not know
# about: it generates a target compiling AppDelegate.swift and nothing else.
#
# Every file here existed in the repo, and none was in the app target's compile
# sources — so GateBridge was never built, @objc(FreeRadicals) never registered,
# and NativeModules.FreeRadicals would have been undefined on a device. The JS
# degrades to a no-op in that case, which means the symptom is not a crash but
# an app that quietly shields nothing. A file existing is not a file compiled.
# GateBridge.m carries the RCT_EXTERN_MODULE macro. Leaving it out is the same
# bug one layer down: the Swift compiles, the class exists, and React Native is
# never told about it, so NativeModules.FreeRadicals is still undefined.
# Keychain.swift is app-only, not SHARED: the monitor extension re-raises the
# shield and never needs a token, so it has no business holding the code that
# can read one.
APP_SOURCES = ['FreeRadicals/AppDelegate.swift'] + SHARED +
              ['FreeRadicals/GateBridge.swift', 'FreeRadicals/GateBridge.m',
               'FreeRadicals/Keychain.swift']

project = Xcodeproj::Project.open(PROJECT)
app = project.targets.find { |t| t.name == APP } or abort "no #{APP} target"

# The app's own entitlements were written but never referenced by any build
# setting, so the app shipped without Family Controls or the App Group. Wire it.
app.build_configurations.each do |c|
  c.build_settings['CODE_SIGN_ENTITLEMENTS'] = "#{APP}/#{APP}.entitlements"
end

# Extensions ride inside the app bundle under PlugIns. Without this phase they
# build and are never embedded, which looks like a working build and a shield
# that simply never appears.
embed = app.build_phases.find do |ph|
  ph.is_a?(Xcodeproj::Project::Object::PBXCopyFilesBuildPhase) && ph.name == 'Embed App Extensions'
end
unless embed
  embed = app.new_copy_files_build_phase('Embed App Extensions')
  embed.symbol_dst_subfolder_spec = :plug_ins
  # Must run after the app's own code is built and signed.
  app.build_phases.delete(embed)
  app.build_phases.insert(app.build_phases.index(app.frameworks_build_phase) + 1, embed)
end

# Attach only what a target is not already compiling.
#
# Skipping an existing target wholesale was not idempotence, it was a blind
# spot: adding a file to SHARED then had no effect on targets that already
# existed, so a new shared source silently never reached the extension and the
# first sign of it was a link error on a Mac — or, worse, a build that worked
# because the extension never referenced the missing type.
#
# Adding a reference a target already has would duplicate the build file, so
# each path is checked against that target's own compile sources.
def attach(project, target, group, paths)
  have = target.source_build_phase.files.filter_map { |f| f.file_ref&.path }
  paths.reject { |path| have.include?(path) }.each do |path|
    abort "missing source: #{path}" unless File.exist?(path)
    ref = project.main_group.find_file_by_path(path) || group.new_reference(path)
    target.add_file_references([ref])
    yield path if block_given?
  end
end

added = []
rewired = []

# The app first: without these it builds, launches, and enforces nothing.
app_group = project.main_group.find_subpath(APP, true)
app_group.set_source_tree('SOURCE_ROOT')
attach(project, app, app_group, APP_SOURCES) { |path| rewired << "#{APP}: #{path}" }
EXTENSIONS.each do |name, (source, needs_shared)|
  files = [source] + (needs_shared ? SHARED : [])

  if (existing = project.targets.find { |t| t.name == name })
    group = project.main_group.find_subpath(name, true)
    group.set_source_tree('SOURCE_ROOT')
    attach(project, existing, group, files) { |path| rewired << "#{name}: #{path}" }
    puts "  = #{name} already present"
    next
  end

  target = project.new_target(:app_extension, name, :ios, DEPLOY, nil, :swift)

  target.build_configurations.each do |c|
    s = c.build_settings
    s['PRODUCT_BUNDLE_IDENTIFIER']  = "com.freeradicals.#{name}"
    s['PRODUCT_NAME']               = '$(TARGET_NAME)'
    s['INFOPLIST_FILE']             = "#{name}/Info.plist"
    s['CODE_SIGN_ENTITLEMENTS']     = "#{name}/#{name}.entitlements"
    s['GENERATE_INFOPLIST_FILE']    = 'NO'   # we supply one, with the identifier in it
    s['SWIFT_VERSION']              = '5.0'
    s['TARGETED_DEVICE_FAMILY']     = '1,2'
    s['MARKETING_VERSION']          = '1.0'
    s['CURRENT_PROJECT_VERSION']    = '1'
    s['SKIP_INSTALL']               = 'YES'  # an appex is never installed alone
    s['ALWAYS_EMBED_SWIFT_STANDARD_LIBRARIES'] = 'NO' # the host app embeds them
    s['CODE_SIGN_STYLE']            = 'Automatic'
    s['LD_RUNPATH_SEARCH_PATHS']    =
      ['$(inherited)', '@executable_path/Frameworks', '@executable_path/../../Frameworks']
  end

  group = project.main_group.find_subpath(name, true)
  group.set_source_tree('SOURCE_ROOT')

  attach(project, target, group, files)

  app.add_dependency(target)
  embed.add_file_reference(target.product_reference, true)
  added << name
  puts "  + #{name}  (#{files.length} source#{files.length == 1 ? '' : 's'})"
end

project.save
puts "saved. added: #{added.empty? ? '(none)' : added.join(', ')}"
unless rewired.empty?
  puts "       sources attached to existing targets:"
  rewired.each { |line| puts "         #{line}" }
end
