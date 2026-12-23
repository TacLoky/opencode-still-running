// Bootstrap over stdin to avoid Windows command-line length limits and temporary scripts.
export const bootstrap = `
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$src=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
Add-Type -TypeDefinition $src -ReferencedAssemblies System.Web.Extensions,System.Core
[Scope]::Run()
`;

export const worker = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
public class Scope {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
 struct Entry {
  public int size,usage,pid; public UIntPtr heap;
  public int module,threads,parent,priority,flags;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string name;
 }
 [StructLayout(LayoutKind.Sequential)]
 struct Memory {
  public int size,faults;
  public UIntPtr peak,working,min,max,a,b,c,d;
 }
 struct Io { public long a,b,c,read,write,other; }
 [DllImport("kernel32")] static extern IntPtr CreateToolhelp32Snapshot(int flags,int pid);
 [DllImport("kernel32",CharSet=CharSet.Unicode)] static extern bool Process32First(IntPtr h,ref Entry e);
 [DllImport("kernel32",CharSet=CharSet.Unicode)] static extern bool Process32Next(IntPtr h,ref Entry e);
 [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
 [DllImport("kernel32")] static extern IntPtr OpenProcess(int rights,bool inherit,int pid);
 [DllImport("kernel32")] static extern int GetCurrentProcessId();
 [DllImport("kernel32")] static extern bool GetProcessTimes(IntPtr h,out long start,out long end,out long k,out long u);
 [DllImport("kernel32")] static extern bool GetProcessIoCounters(IntPtr h,out Io io);
 [DllImport("psapi")] static extern bool GetProcessMemoryInfo(IntPtr h,ref Memory m,int size);
 [DllImport("ntdll")] static extern int NtQueryInformationProcess(IntPtr h,int cls,IntPtr data,int size,out int len);
 [DllImport("iphlpapi")] static extern int GetExtendedTcpTable(IntPtr p,ref int size,bool sort,int af,int cls,int zero);
 [DllImport("iphlpapi")] static extern int GetExtendedUdpTable(IntPtr p,ref int size,bool sort,int af,int cls,int zero);
 static string Command(IntPtr h){
  int size;
  NtQueryInformationProcess(h,60,IntPtr.Zero,0,out size);
  if(size<16||size>131072)return null;
  IntPtr data=Marshal.AllocHGlobal(size);
  try{
   if(NtQueryInformationProcess(h,60,data,size,out size)!=0)return null;
   return Marshal.PtrToStringUni(Marshal.ReadIntPtr(data,IntPtr.Size),(ushort)Marshal.ReadInt16(data)/2);
  } finally { Marshal.FreeHGlobal(data); }
 }
 // OWNER_PID rows: IPv6 adds 16-byte addresses and scope IDs. Ports are network order.
 static bool Ports(Dictionary<int,List<object>> ports,bool tcp,bool v6){
  int size=0,af=v6?23:2,stride=tcp?(v6?56:24):(v6?28:12);
  IntPtr buf=IntPtr.Zero;
  try{
   for(int attempt=0;attempt<4;attempt++){
    int rc=tcp?GetExtendedTcpTable(buf,ref size,false,af,3,0):GetExtendedUdpTable(buf,ref size,false,af,1,0);
    if(rc==122){buf=buf==IntPtr.Zero?Marshal.AllocHGlobal(size):Marshal.ReAllocHGlobal(buf,(IntPtr)size);continue;}
    if(rc!=0)return false;
    for(int i=0;i<Marshal.ReadInt32(buf);i++){
     IntPtr row=IntPtr.Add(buf,4+i*stride);
     int pid=Marshal.ReadInt32(row,stride-4);
     if(!ports.ContainsKey(pid))continue;
     byte[] bytes=new byte[v6?16:4];
     Marshal.Copy(IntPtr.Add(row,tcp&&!v6?4:0),bytes,0,bytes.Length);
     int offset=v6?20:(tcp?8:4);
     int port=Marshal.ReadByte(row,offset)*256+Marshal.ReadByte(row,offset+1);
     if(port>0)ports[pid].Add(new {protocol=tcp?"tcp":"udp",address=new System.Net.IPAddress(bytes).ToString(),port});
    }
    return true;
   }
   return false;
  } finally {Marshal.FreeHGlobal(buf);}
 }
 static Dictionary<int,long> tracked=new Dictionary<int,long>();
 static Dictionary<int,string> commands=new Dictionary<int,string>();
 static long Now(){return (DateTime.UtcNow.ToFileTimeUtc()-116444736000000000L)/10000;}
 [DllImport("kernel32",CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h,int flags,System.Text.StringBuilder path,ref int size);
 [DllImport("advapi32")] static extern bool OpenProcessToken(IntPtr h,int rights,out IntPtr token);
 [DllImport("kernel32")] static extern bool ProcessIdToSessionId(int pid,out int session);
 // PersistentPty runs outside the service's process tree. Match the standard
 // per-user binary layout AND daemon invocation, never just the filename.
 static bool LocalPty(IntPtr h,int pid){
  int here,there;
  if(!ProcessIdToSessionId(GetCurrentProcessId(),out here)||!ProcessIdToSessionId(pid,out there)||here!=there)return false;
  int size=32768;
  var path=new System.Text.StringBuilder(size);
  if(!QueryFullProcessImageName(h,0,path,ref size))return false;
  // A custom cache is a separate host boundary, not an extra search root.
  var cache=Environment.GetEnvironmentVariable("XDG_CACHE_HOME");
  if(String.IsNullOrEmpty(cache))cache=Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)+@"\.cache";
  if(!System.Text.RegularExpressions.Regex.IsMatch(cache,@"^[A-Za-z]:[\\/]"))return false;
  var root=System.IO.Path.GetFullPath(cache).TrimEnd('\\')+@"\opencode\bin\opencode-pty\";
  if(!path.ToString().StartsWith(root,StringComparison.OrdinalIgnoreCase)||
     !System.Text.RegularExpressions.Regex.IsMatch(path.ToString().Substring(root.Length),@"^[^\\]+\\opencode-pty\.exe$",System.Text.RegularExpressions.RegexOptions.IgnoreCase))return false;
  IntPtr token;
  if(!OpenProcessToken(h,8,out token))return false;
  try{
   using(var owner=new System.Security.Principal.WindowsIdentity(token))
   using(var self=System.Security.Principal.WindowsIdentity.GetCurrent()){
    if(!self.User.Equals(owner.User))return false;
   }
  }finally{CloseHandle(token);}
  return System.Text.RegularExpressions.Regex.IsMatch(Command(h)??"",@"^(?:""[^""]+""|\S+)\s+daemon\s+--runtime-dir\s+.+\s+--name\s+\S+");
 }
 static object Sample(int[] roots,bool local){
  var all=new Dictionary<int,Entry>();
  IntPtr snap=CreateToolhelp32Snapshot(2,0);
  if(snap==new IntPtr(-1))throw new Exception("snapshot failed");
  try{
   Entry e=new Entry(); e.size=Marshal.SizeOf(e);
   if(!Process32First(snap,ref e))throw new Exception("enumeration failed");
   do{if(e.pid>0&&e.pid!=GetCurrentProcessId())all[e.pid]=e;}while(Process32Next(snap,ref e));
  } finally {CloseHandle(snap);}
  if(roots==null)return System.Linq.Enumerable.ToArray(System.Linq.Enumerable.Select(all.Values,e=>new {e.pid,e.name}));
  var ancestors=new HashSet<int>();
  foreach(int root in roots){
   int p=root;
   while(all.ContainsKey(p)&&ancestors.Add(p))p=all[p].parent;
  }
  var queue=new Queue<int>(roots);
  if(local)foreach(Entry e in all.Values)
   if(String.Equals(e.name,"opencode-pty.exe",StringComparison.OrdinalIgnoreCase))queue.Enqueue(e.pid);
  foreach(int pid in tracked.Keys)queue.Enqueue(pid);
  var next=new Dictionary<int,long>();
  var cache=new Dictionary<int,string>();
  var rows=new List<object>();
  var ports=new Dictionary<int,List<object>>();
  var seen=new HashSet<int>();
  var children=new Dictionary<int,List<int>>();
  foreach(Entry e in all.Values){
   if(!children.ContainsKey(e.parent))children[e.parent]=new List<int>();
   children[e.parent].Add(e.pid);
  }
  long timestamp=Now();
  while(queue.Count>0||ancestors.Count>0){
   bool tree=queue.Count>0;
   int pid=tree?queue.Dequeue():System.Linq.Enumerable.First(ancestors);
   ancestors.Remove(pid);
   if(!all.ContainsKey(pid)||seen.Contains(pid))continue;
   Entry e=all[pid];
   IntPtr h=OpenProcess(0x1000,false,pid);
   if(h==IntPtr.Zero)continue;
   try{
    long start,end,k,u,old;
    if(!GetProcessTimes(h,out start,out end,out k,out u)||end!=0)continue;
    bool known=tracked.TryGetValue(pid,out old)&&old==start;
    bool ptyHost=false;
    if(local&&String.Equals(e.name,"opencode-pty.exe",StringComparison.OrdinalIgnoreCase)){
     try{ptyHost=LocalPty(h,pid);}catch{ptyHost=false;}
     if(!ptyHost)continue;
    }
    if(tree&&!known&&!ptyHost&&Array.IndexOf(roots,pid)<0&&(!next.ContainsKey(e.parent)||next[e.parent]>start))continue;
    seen.Add(pid);
    if(tree){
     next[pid]=start;
     cache[pid]=known?commands[pid]:Command(h);
     if(children.ContainsKey(pid))foreach(int child in children[pid])queue.Enqueue(child);
    }
    Memory m=new Memory(); m.size=Marshal.SizeOf(m);
    bool rssAvailable=GetProcessMemoryInfo(h,ref m,m.size);
    Io io; bool ok=GetProcessIoCounters(h,out io);
    ports[pid]=new List<object>();
    rows.Add(new {pid,ptyHost,parentPid=e.parent,name=e.name,startedAt=(start-116444736000000000L)/10000,
     timestamp,cpuMs=(k+u)/10000.0,rssAvailable,rssBytes=m.working.ToUInt64(),commandLine=tree?cache[pid]:null,
     read=ok?(long?)io.read:null,write=ok?(long?)io.write:null,ports=ports[pid]});
   } finally {CloseHandle(h);}
  }
  bool complete=Ports(ports,true,false)&Ports(ports,false,false)&Ports(ports,true,true)&Ports(ports,false,true);
  tracked=next;commands=cache;
  return new {rows,complete,cores=Environment.ProcessorCount};
 }
 public static void Run(){
  var json=new JavaScriptSerializer(){MaxJsonLength=16777216};
  string line;
  while((line=Console.ReadLine())!=null){
   bool local=line.StartsWith("local:");
   Console.WriteLine(json.Serialize(Sample(line=="discover"?null:json.Deserialize<int[]>(local?line.Substring(6):line),local)));
  }
 }
}`;
