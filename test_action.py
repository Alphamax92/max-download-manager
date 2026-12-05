import urllib.request, json
test_path = r"C:\Users\maxvi\Downloads\MDM\Programs"
req = urllib.request.Request('http://127.0.0.1:8765/api/action', data=json.dumps({'action':'REVEAL_FOLDER', 'targetPath': test_path}).encode('utf-8'), headers={'Content-Type':'application/json'})
try:
    with urllib.request.urlopen(req) as resp:
        print('Reveal Folder Success:', resp.read().decode('utf-8'))
except urllib.error.HTTPError as e:
    print('HTTP Error:', e.code, e.read().decode('utf-8'))
